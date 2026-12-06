import crypto from 'node:crypto';
import { getGlobalPrisma } from '../../../infrastructure/prisma.js';
import { logger } from '../../../infrastructure/logger.js';
import { PaymentStatus } from './provider.js';

export interface PaymentMetadata {
  purpose: 'PLAN';
  planSlug: string;
  planName: string;
  billingInterval: 'MONTHLY' | 'ANNUAL';
  subtotal: number;
  taxAmount: number;
  requestedBy: string;
  gatewayRef?: string;
  paidAt?: string;
  invoiceNo?: string;
  /** Set when the money arrived but switching the plan failed: needs a human. */
  activationError?: string;
}

export interface PaymentDto {
  id: string;
  tenantId: string;
  provider: string;
  /** Our transaction id (sent to the gateway). Unique. */
  providerRef: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
  failureReason?: string;
  metadata: PaymentMetadata;
  createdAt: string;
}

const memory = new Map<string, PaymentDto>();

const toDto = (r: any): PaymentDto => ({
  id: r.id,
  tenantId: r.tenantId,
  provider: r.provider,
  providerRef: r.providerRef,
  amount: Number(r.amount),
  currency: r.currency,
  status: r.status,
  failureReason: r.failureReason || undefined,
  metadata: (r.metadata || {}) as PaymentMetadata,
  createdAt: new Date(r.createdAt).toISOString(),
});

export const newPaymentId = () => crypto.randomUUID();
export const tranIdFor = (paymentId: string) => `VT-${paymentId}`;

/** Prisma is best effort here, like invoices: a database hiccup must not lose the in-memory record. */
export async function savePayment(p: PaymentDto): Promise<void> {
  memory.set(p.id, p);
  const prisma = getGlobalPrisma() as any;
  if (!prisma) return;
  try {
    await prisma.paymentRecord.upsert({
      where: { id: p.id },
      update: { status: p.status, failureReason: p.failureReason ?? null, metadata: p.metadata as any },
      create: {
        id: p.id,
        tenantId: p.tenantId,
        provider: p.provider,
        providerRef: p.providerRef,
        amount: p.amount,
        currency: p.currency,
        status: p.status,
        failureReason: p.failureReason ?? null,
        metadata: p.metadata as any,
      },
    });
  } catch (err: any) {
    logger.warn({ err: err?.message, paymentId: p.id }, 'payments.save_prisma_warning');
  }
}

export async function findPaymentByTranId(tranId: string): Promise<PaymentDto | undefined> {
  const prisma = getGlobalPrisma() as any;
  if (prisma) {
    try {
      const row = await prisma.paymentRecord.findFirst({ where: { providerRef: tranId } });
      if (row) return toDto(row);
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'payments.find_prisma_warning');
    }
  }
  return [...memory.values()].find((p) => p.providerRef === tranId);
}

export async function findPaymentById(id: string): Promise<PaymentDto | undefined> {
  const mem = memory.get(id);
  if (mem) return mem;
  const prisma = getGlobalPrisma() as any;
  if (prisma) {
    try {
      const row = await prisma.paymentRecord.findUnique({ where: { id } });
      if (row) return toDto(row);
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'payments.find_prisma_warning');
    }
  }
  return undefined;
}

/**
 * Moves a payment to PAID exactly once. Returns true only for the caller that made the change, so the success redirect
 * and the gateway's server notice (which arrive together) never activate the plan twice.
 */
export async function claimPaid(id: string, patch: Partial<PaymentMetadata>): Promise<PaymentDto | null> {
  const prisma = getGlobalPrisma() as any;
  const current = await findPaymentById(id);
  if (!current || current.status === 'PAID') return null;
  const next: PaymentDto = { ...current, status: 'PAID', failureReason: undefined, metadata: { ...current.metadata, ...patch } };
  if (prisma) {
    try {
      const res = await prisma.paymentRecord.updateMany({
        where: { id, status: { not: 'PAID' } },
        data: { status: 'PAID', failureReason: null, metadata: next.metadata as any },
      });
      if (res.count === 0) return null; // another instance won
    } catch (err: any) {
      logger.warn({ err: err?.message, paymentId: id }, 'payments.claim_prisma_warning');
    }
  }
  // Memory is single-threaded: check-and-set with no await in between.
  const live = memory.get(id);
  if (live?.status === 'PAID') return null;
  memory.set(id, next);
  return next;
}

export async function listPayments(filter: { status?: string; tenantId?: string } = {}, limit = 200): Promise<PaymentDto[]> {
  const byId = new Map<string, PaymentDto>();
  const prisma = getGlobalPrisma() as any;
  if (prisma) {
    try {
      const rows = await prisma.paymentRecord.findMany({
        where: { ...(filter.status ? { status: filter.status } : {}), ...(filter.tenantId ? { tenantId: filter.tenantId } : {}) },
        orderBy: { createdAt: 'desc' },
        take: limit,
      });
      for (const r of rows) byId.set(r.id, toDto(r));
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'payments.list_prisma_warning');
    }
  }
  for (const p of memory.values()) {
    if (filter.status && p.status !== filter.status) continue;
    if (filter.tenantId && p.tenantId !== filter.tenantId) continue;
    if (!byId.has(p.id)) byId.set(p.id, p);
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}
