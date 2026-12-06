import crypto from 'node:crypto';
import { db } from '../../infrastructure/database.js';
import { getGlobalPrisma } from '../../infrastructure/prisma.js';
import { logger } from '../../infrastructure/logger.js';
import { recordAudit } from '../audit/audit.service.js';
import { isUniqueViolation, nextInvoiceNumber } from './invoice_number.js';

export interface PlanEntitlementDto {
  featureKey: string;
  state: 'ENABLED' | 'DISABLED' | 'LIMIT';
  limitValue?: number | null;
}

export interface PlanDto {
  id: string;
  slug: string;
  name: string;
  description: string;
  monthlyPrice: number;
  annualPrice: number;
  currency: string;
  trialDays: number;
  publicVisible: boolean;
  entitlements: PlanEntitlementDto[];
}

export interface CreditAccountDto {
  tenantId: string;
  availableCredits: number;
  /** Unused part of the monthly allowance (included in availableCredits). */
  allowanceRemaining: number;
  /** Admin-granted credits, spent after the allowance (included in availableCredits). */
  extraCredits: number;
  reservedCredits: number;
  promoCredits: number;
  updatedAt: string;
}

export interface CreditLedgerDto {
  id: string;
  tenantId: string;
  type: 'ALLOCATE' | 'PROMO_GRANT' | 'MANUAL_ADD' | 'MANUAL_DEDUCT' | 'RESERVE' | 'CONSUME' | 'RELEASE';
  delta: number;
  balanceAfter: number;
  reason: string;
  actor: string;
  referenceId: string;
  idempotencyKey?: string;
  createdAt: string;
}

export interface InvoiceDto {
  id: string;
  tenantId: string;
  invoiceNo: string;
  period: string;
  subtotal: number;
  taxAmount: number;
  total: number;
  currency: string;
  status: 'PAID' | 'OPEN' | 'VOID';
  dueDate: string;
  issuedAt: string;
}

const DEFAULT_PLANS: PlanDto[] = [
  {
    id: 'plan_starter',
    slug: 'STARTER',
    name: 'Starter Atelier',
    description: 'Essential virtual try-on & storefront tools for boutique fashion brands.',
    monthlyPrice: 49,
    annualPrice: 470,
    currency: 'BDT',
    trialDays: 14,
    publicVisible: true,
    entitlements: [
      { featureKey: 'max_products', state: 'LIMIT', limitValue: 50 },
      { featureKey: 'monthly_tryons', state: 'LIMIT', limitValue: 500 },
      { featureKey: 'high_fidelity_vton', state: 'DISABLED', limitValue: 0 },
      { featureKey: 'api_webhooks', state: 'DISABLED', limitValue: 0 },
    ],
  },
  {
    id: 'plan_pro',
    slug: 'PRO',
    name: 'Pro Studio',
    description: 'High-fidelity VTON models, marketplace featuring, and team collaboration.',
    monthlyPrice: 149,
    annualPrice: 1430,
    currency: 'BDT',
    trialDays: 14,
    publicVisible: true,
    entitlements: [
      { featureKey: 'max_products', state: 'LIMIT', limitValue: 250 },
      { featureKey: 'monthly_tryons', state: 'LIMIT', limitValue: 2500 },
      { featureKey: 'high_fidelity_vton', state: 'ENABLED', limitValue: 1 },
      { featureKey: 'api_webhooks', state: 'ENABLED', limitValue: 1 },
    ],
  },
  {
    id: 'plan_enterprise',
    slug: 'ENTERPRISE',
    name: 'Enterprise Maison',
    description: 'Dedicated high-throughput GPU routing, multi-brand staff RBAC, and SLAs.',
    monthlyPrice: 499,
    annualPrice: 4790,
    currency: 'BDT',
    trialDays: 30,
    publicVisible: true,
    entitlements: [
      { featureKey: 'max_products', state: 'LIMIT', limitValue: 10000 },
      { featureKey: 'monthly_tryons', state: 'LIMIT', limitValue: 15000 },
      { featureKey: 'high_fidelity_vton', state: 'ENABLED', limitValue: 1 },
      { featureKey: 'api_webhooks', state: 'ENABLED', limitValue: 1 },
    ],
  },
];

const memoryPlans = new Map<string, PlanDto>(DEFAULT_PLANS.map((p) => [p.id, p]));
const memoryLedger: CreditLedgerDto[] = [];
const memoryInvoices: InvoiceDto[] = [];

/** What a plan costs for an interval: subtotal, 8% tax and total. One place, so checkout and invoices always agree. */
export function planPrice(plan: Pick<PlanDto, 'monthlyPrice' | 'annualPrice'>, interval: 'MONTHLY' | 'ANNUAL' = 'MONTHLY') {
  const subtotal = interval === 'ANNUAL' ? plan.annualPrice : plan.monthlyPrice;
  const taxAmount = Number((subtotal * 0.08).toFixed(2));
  return { subtotal, taxAmount, total: Number((subtotal + taxAmount).toFixed(2)) };
}

/** Plan builder problems the admin can fix; the message is safe to show. */
export class PlanError extends Error {
  constructor(message: string, readonly status: 404 | 409 = 409) { super(message); }
}

/** The three plans the platform re-creates on start. They can be hidden but not deleted. */
export const BUILT_IN_PLAN_IDS = new Set(DEFAULT_PLANS.map((p) => p.id));

/** A grant or deduction that cannot be made; the message is safe to show the admin. */
export class CreditChangeError extends Error {}

export class BillingCreditService {
  public async seedDefaultPlans(): Promise<PlanDto[]> {
    const prisma = getGlobalPrisma();
    if (prisma) {
      try {
        for (const p of DEFAULT_PLANS) {
          await prisma.plan.upsert({
            where: { id: p.id },
            update: {},
            create: {
              id: p.id,
              slug: p.slug,
              name: p.name,
              description: p.description,
              monthlyPrice: p.monthlyPrice,
              annualPrice: p.annualPrice,
              currency: p.currency,
              trialDays: p.trialDays,
              publicVisible: p.publicVisible,
            },
          });
          for (const ent of p.entitlements) {
            await prisma.planEntitlement.upsert({
              where: { planId_featureKey: { planId: p.id, featureKey: ent.featureKey } },
              update: {},
              create: {
                planId: p.id,
                featureKey: ent.featureKey,
                state: ent.state,
                limitValue: ent.limitValue ?? null,
              },
            });
          }
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.seed_plans_prisma_warning');
      }
    }
    return Array.from(memoryPlans.values());
  }

  public async listPlans(includeHidden = false): Promise<PlanDto[]> {
    await this.seedDefaultPlans();
    const prisma = getGlobalPrisma();
    if (prisma) {
      try {
        const rows = await prisma.plan.findMany({
          where: includeHidden ? {} : { publicVisible: true },
          include: { entitlements: true },
          orderBy: { monthlyPrice: 'asc' },
        });
        if (rows.length > 0) {
          return rows.map((r: any) => ({
            id: r.id,
            slug: r.slug,
            name: r.name,
            description: r.description || '',
            monthlyPrice: Number(r.monthlyPrice),
            annualPrice: Number(r.annualPrice),
            currency: 'BDT',
            trialDays: r.trialDays,
            publicVisible: r.publicVisible,
            entitlements: (r.entitlements || []).map((e: any) => ({
              featureKey: e.featureKey,
              state: e.state,
              limitValue: e.limitValue,
            })),
          }));
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.list_plans_prisma_warning');
      }
    }
    return Array.from(memoryPlans.values()).filter((p) => includeHidden || p.publicVisible);
  }

  public async upsertPlan(input: PlanDto, actorId: string, actorRole: string, correlationId?: string): Promise<PlanDto> {
    const existing = await this.listPlans(true);
    const clash = existing.find((p) => p.slug === input.slug && p.id !== input.id);
    if (clash) throw new PlanError(`The slug ${input.slug} is already used by "${clash.name}".`);
    const current = existing.find((p) => p.id === input.id);
    // Subscriptions store the slug, so renaming it would orphan every tenant on this plan.
    if (current && current.slug !== input.slug) throw new PlanError('A plan slug cannot be changed after it is created.');

    memoryPlans.set(input.id, input);
    const prisma = getGlobalPrisma();
    if (prisma) {
      try {
        await prisma.plan.upsert({
          where: { id: input.id },
          update: {
            name: input.name,
            description: input.description,
            monthlyPrice: input.monthlyPrice,
            annualPrice: input.annualPrice,
            currency: input.currency,
            trialDays: input.trialDays,
            publicVisible: input.publicVisible,
          },
          create: {
            id: input.id,
            slug: input.slug,
            name: input.name,
            description: input.description,
            monthlyPrice: input.monthlyPrice,
            annualPrice: input.annualPrice,
            currency: input.currency,
            trialDays: input.trialDays,
            publicVisible: input.publicVisible,
          },
        });
        // Entitlements the builder removed must go too, or they come back on the next read.
        await prisma.planEntitlement.deleteMany({
          where: { planId: input.id, featureKey: { notIn: input.entitlements.map((e) => e.featureKey) } },
        });
        for (const ent of input.entitlements) {
          await prisma.planEntitlement.upsert({
            where: { planId_featureKey: { planId: input.id, featureKey: ent.featureKey } },
            update: { state: ent.state, limitValue: ent.limitValue ?? null },
            create: { planId: input.id, featureKey: ent.featureKey, state: ent.state, limitValue: ent.limitValue ?? null },
          });
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.upsert_plan_prisma_warning');
      }
    }

    await recordAudit({
      actorId,
      actorRole,
      action: current ? 'ADMIN_PLAN_UPDATED' : 'ADMIN_PLAN_CREATED',
      entity: 'Plan',
      entityId: input.id,
      correlationId,
      details: {
        slug: input.slug,
        monthlyPrice: input.monthlyPrice,
        annualPrice: input.annualPrice,
        before: current ? { monthlyPrice: current.monthlyPrice, annualPrice: current.annualPrice, publicVisible: current.publicVisible } : undefined,
      },
    });

    return input;
  }

  /** Deletes a plan nobody is on. Plans in use (or built in) must be hidden instead. */
  public async deletePlan(id: string, actorId: string, actorRole: string, correlationId?: string): Promise<void> {
    const plan = (await this.listPlans(true)).find((p) => p.id === id);
    if (!plan) throw new PlanError('Plan not found.', 404);
    if (BUILT_IN_PLAN_IDS.has(id)) throw new PlanError('Built-in plans cannot be deleted. Hide the plan instead.');
    const users = this.countSubscribers(plan.slug);
    if (users > 0) throw new PlanError(`${users} shop(s) are on this plan. Hide it from new sign-ups instead, or move them first.`);

    memoryPlans.delete(id);
    const prisma = getGlobalPrisma();
    if (prisma) {
      try {
        await prisma.plan.delete({ where: { id } });
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.delete_plan_prisma_warning');
      }
    }
    await recordAudit({ actorId, actorRole, action: 'ADMIN_PLAN_DELETED', entity: 'Plan', entityId: id, correlationId, details: { slug: plan.slug } });
  }

  /** How many shops are subscribed to a plan slug. */
  public countSubscribers(slug: string): number {
    return db.getTenants().filter((t) => db.getSubscription(t.id)?.plan === slug).length;
  }

  /**
   * What a shop can still spend: the unused monthly allowance, plus extra credits granted by an admin. Both live on the
   * subscription, which is what every try-on checks (db.reserveGeneration).
   */
  public async getCreditBalance(tenantId: string): Promise<CreditAccountDto> {
    const sub = db.getSubscription(tenantId);
    const allowanceRemaining = sub ? Math.max(0, sub.tryOnMonthlyQuota - sub.tryOnUsed) : 0;
    const extraCredits = sub?.extraCredits ?? 0;
    return {
      tenantId,
      availableCredits: allowanceRemaining + extraCredits,
      allowanceRemaining,
      extraCredits,
      reservedCredits: db.getUsageLedger(tenantId).filter((e) => e.status === 'RESERVED').length,
      promoCredits: 0, // promo grants are extra credits too; the history keeps the label
      updatedAt: new Date(sub?.updatedAt ?? Date.now()).toISOString(),
    };
  }

  /** What a finished try-on cost with the AI provider. */
  public async recordGenerationCost(input: {
    tenantId: string;
    generationId: string;
    providerId?: string;
    modelKey?: string;
    estProviderUsd?: number;
  }): Promise<void> {
    const prisma = getGlobalPrisma();
    if (!prisma) return;
    try {
      await prisma.aiCostRecord.create({
        data: {
          tenantId: input.tenantId,
          generationJobId: input.generationId,
          providerId: input.providerId || 'local',
          modelKey: input.modelKey || 'default-tryon',
          estProviderUsd: input.estProviderUsd ?? 0.04,
          billedCredits: 1,
        },
      });
    } catch (err: any) {
      logger.warn({ err: err?.message }, 'billing.generation_cost_prisma_warning');
    }
  }

  /**
   * Grants (or removes) a shop's extra credits and writes the matching history entry. The monthly allowance and plan
   * changes never touch extra credits.
   *
   * With a database, the balance and its history are saved together or not at all. Credits being removed are set
   * aside in memory first, so no try-on can spend them while the write is in progress; credits being granted become
   * spendable only once saved. Try-on counting is held in memory, so this assumes a single backend instance.
   */
  private async changeExtraCredits(input: {
    tenantId: string;
    delta: number;
    promo?: boolean;
    reason: string;
    actor: string;
  }): Promise<{ applied: number; balanceAfter: number; entryType: CreditLedgerDto['type'] }> {
    await db.whenSaved(); // a shop created a moment ago must exist in the database first
    const sub = db.getSubscription(input.tenantId);
    if (!sub) throw new CreditChangeError('This tenant has no subscription.');

    // A deduction stops at zero; `applied` is what really changed.
    const applied = input.delta > 0 ? input.delta : -Math.min(sub.extraCredits ?? 0, -input.delta);
    if (applied === 0) throw new CreditChangeError('This tenant has no extra credits to remove.');
    const entryType: CreditLedgerDto['type'] =
      applied < 0 ? 'MANUAL_DEDUCT' : input.promo ? 'PROMO_GRANT' : 'MANUAL_ADD';
    const referenceId = `adj_${Date.now()}`;
    if (applied < 0) db.changeExtraCredits(input.tenantId, applied);

    const prisma = getGlobalPrisma();
    let balanceAfter = (sub.extraCredits ?? 0) + Math.max(0, applied);
    if (prisma) {
      try {
        balanceAfter = await prisma.$transaction(async (tx: any) => {
          // Updating first locks the row, so history entries are stamped in the order the changes happen.
          const row = await tx.subscription.update({
            where: { tenantId: input.tenantId },
            data: { extraCredits: { increment: applied } },
            select: { extraCredits: true },
          });
          await tx.aiCreditLedger.create({
            data: {
              tenantId: input.tenantId,
              type: entryType,
              delta: applied,
              balanceAfter: row.extraCredits,
              reason: input.reason,
              actor: input.actor.slice(0, 128),
              referenceId,
              createdAt: new Date(),
            },
          });
          return row.extraCredits;
        });
      } catch (err) {
        if (applied < 0) db.changeExtraCredits(input.tenantId, -applied);
        throw err;
      }
    }
    if (applied > 0) db.changeExtraCredits(input.tenantId, applied);
    if (!prisma) {
      memoryLedger.unshift({
        id: crypto.randomUUID(),
        tenantId: input.tenantId,
        type: entryType,
        delta: applied,
        balanceAfter,
        reason: input.reason,
        actor: input.actor,
        referenceId,
        createdAt: new Date().toISOString(),
      });
    }
    return { applied, balanceAfter, entryType };
  }

  public async adjustCredits(input: {
    tenantId: string;
    delta: number;
    promo?: boolean;
    reason: string;
    actorId: string;
    actorRole: string;
    correlationId?: string;
  }): Promise<CreditAccountDto> {
    const { applied, balanceAfter, entryType } = await this.changeExtraCredits({
      tenantId: input.tenantId,
      delta: input.delta,
      promo: input.promo,
      reason: input.reason,
      actor: input.actorId,
    });

    await recordAudit({
      actorId: input.actorId,
      actorRole: input.actorRole,
      tenantId: input.tenantId,
      action: `CREDITS_${entryType}`,
      entity: 'Subscription',
      entityId: input.tenantId,
      reason: input.reason,
      correlationId: input.correlationId,
      details: { requested: input.delta, delta: applied, extraCredits: balanceAfter },
    });

    return this.getCreditBalance(input.tenantId);
  }

  public async changeTenantPlan(input: {
    tenantId: string;
    planSlug: string;
    billingInterval?: 'MONTHLY' | 'ANNUAL';
    actorId: string;
    actorRole: string;
    correlationId?: string;
    /** Set when the plan is being switched because this gateway payment succeeded. */
    paymentId?: string;
  }) {
    const plans = await this.listPlans(true);
    const plan = plans.find((p) => p.slug === input.planSlug);
    if (!plan) throw new PlanError(`Plan ${input.planSlug} does not exist.`, 404);
    const prodLimit = plan.entitlements.find((e) => e.featureKey === 'max_products')?.limitValue ?? 50;
    const quota = plan.entitlements.find((e) => e.featureKey === 'monthly_tryons')?.limitValue ?? 500;

    const updatedSub = db.updateSubscription(input.tenantId, {
      plan: plan.slug,
      productLimit: prodLimit,
      tryOnMonthlyQuota: quota,
      status: 'ACTIVE',
    });

    const { subtotal, taxAmount, total } = planPrice(plan, input.billingInterval);
    const invoice = await this.issueInvoice({
      tenantId: input.tenantId,
      period: new Date().toISOString().slice(0, 7),
      subtotal,
      taxAmount,
      total,
      currency: plan.currency,
      status: 'PAID',
      dueDate: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
    });

    // Kept apart from the invoice insert so an invoice problem can never skip the plan update.
    const prisma = getGlobalPrisma();
    if (prisma && updatedSub) {
      try {
        await prisma.subscription.updateMany({
          where: { tenantId: input.tenantId },
          data: { planId: plan.id, billingInterval: input.billingInterval || 'MONTHLY' },
        });
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.plan_change_prisma_warning');
      }
    }

    await recordAudit({
      actorId: input.actorId,
      actorRole: input.actorRole,
      tenantId: input.tenantId,
      action: 'SUBSCRIPTION_PLAN_CHANGED',
      entity: 'Subscription',
      entityId: input.tenantId,
      correlationId: input.correlationId,
      details: { planSlug: plan.slug, invoiceNo: invoice.invoiceNo, total, paymentId: input.paymentId },
    });

    return {
      subscription: updatedSub,
      plan,
      credits: await this.getCreditBalance(input.tenantId),
      invoice,
    };
  }

  /** Serialises invoice creation inside this process so two plan changes never pick the same number. */
  private invoiceQueue: Promise<unknown> = Promise.resolve();

  private issueInvoice(fields: Omit<InvoiceDto, 'id' | 'invoiceNo' | 'issuedAt'>): Promise<InvoiceDto> {
    const run = this.invoiceQueue.then(() => this.issueInvoiceLocked(fields));
    this.invoiceQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * The number is one above the highest already used (database and memory), so it keeps counting after a restart.
   * The database's unique invoice_no is the final guard across several backend instances: on a clash we re-read and
   * try the next number. A database error other than a clash keeps the invoice in memory, as before.
   */
  private async issueInvoiceLocked(fields: Omit<InvoiceDto, 'id' | 'invoiceNo' | 'issuedAt'>): Promise<InvoiceDto> {
    const prisma = getGlobalPrisma();
    for (let attempt = 0; attempt < 5; attempt++) {
      const known = (await this.listInvoicesDurable()).map((i) => i.invoiceNo);
      const invoice: InvoiceDto = {
        ...fields,
        id: crypto.randomUUID(),
        invoiceNo: nextInvoiceNumber(known, new Date().getUTCFullYear()),
        issuedAt: new Date().toISOString(),
      };
      if (prisma) {
        try {
          await prisma.invoiceRecord.create({
            data: {
              id: invoice.id,
              tenantId: invoice.tenantId,
              invoiceNo: invoice.invoiceNo,
              period: invoice.period,
              subtotal: invoice.subtotal,
              taxAmount: invoice.taxAmount,
              total: invoice.total,
              currency: invoice.currency,
              status: invoice.status,
              dueDate: new Date(invoice.dueDate),
              issuedAt: new Date(invoice.issuedAt),
            },
          });
        } catch (err: any) {
          if (isUniqueViolation(err)) {
            logger.warn({ invoiceNo: invoice.invoiceNo }, 'billing.invoice_number_taken_retrying');
            continue;
          }
          logger.warn({ err: err?.message }, 'billing.invoice_prisma_warning');
        }
      }
      memoryInvoices.unshift(invoice);
      return invoice;
    }
    throw new Error('Could not allocate a unique invoice number');
  }

  /** Credit history, newest first. With a database connected it is read from there, so it survives a restart. */
  public async listLedger(tenantId?: string, limit = 100): Promise<CreditLedgerDto[]> {
    const prisma = getGlobalPrisma();
    if (!prisma) {
      const entries = tenantId ? memoryLedger.filter((l) => l.tenantId === tenantId) : memoryLedger;
      return entries.slice(0, limit);
    }
    const rows = await prisma.aiCreditLedger.findMany({
      where: tenantId ? { tenantId } : undefined,
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
    return rows.map((r: any) => ({
      id: r.id,
      tenantId: r.tenantId,
      type: r.type,
      delta: r.delta,
      balanceAfter: r.balanceAfter,
      reason: r.reason,
      actor: r.actor,
      referenceId: r.referenceId,
      idempotencyKey: r.idempotencyKey ?? undefined,
      createdAt: r.createdAt.toISOString(),
    }));
  }

  public getInvoices(tenantId?: string): InvoiceDto[] {
    return tenantId ? memoryInvoices.filter((i) => i.tenantId === tenantId) : memoryInvoices;
  }

  /**
   * Invoices that survive a restart: the database rows plus any in-memory ones not stored yet, newest first,
   * de-duplicated by invoice number. Falls back to memory alone when no database is connected.
   */
  public async listInvoicesDurable(): Promise<InvoiceDto[]> {
    const merged = new Map<string, InvoiceDto>();
    const prisma = getGlobalPrisma();
    if (prisma) {
      try {
        const rows = await prisma.invoiceRecord.findMany({ orderBy: { issuedAt: 'desc' } });
        for (const r of rows) {
          merged.set(r.invoiceNo, {
            id: r.id,
            tenantId: r.tenantId,
            invoiceNo: r.invoiceNo,
            period: r.period,
            subtotal: Number(r.subtotal),
            taxAmount: Number(r.taxAmount),
            total: Number(r.total),
            currency: r.currency,
            status: (r.status as InvoiceDto['status']) || 'OPEN',
            dueDate: r.dueDate.toISOString(),
            issuedAt: r.issuedAt.toISOString(),
          });
        }
      } catch (err: any) {
        logger.warn({ err: err?.message }, 'billing.list_invoices_prisma_warning');
      }
    }
    for (const inv of memoryInvoices) if (!merged.has(inv.invoiceNo)) merged.set(inv.invoiceNo, inv);
    return Array.from(merged.values()).sort((a, b) => b.issuedAt.localeCompare(a.issuedAt));
  }
}

export const billingCreditService = new BillingCreditService();

