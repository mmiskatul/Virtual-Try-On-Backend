import { config } from '../../../infrastructure/config.js';
import { getValidatedEnv } from '../../../infrastructure/env.schema.js';
import { SslcommerzProvider } from './sslcommerz.js';
import { SandboxProvider } from './sandbox.js';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED' | 'CANCELLED' | 'HELD';

export interface PaymentSessionInput {
  paymentId: string;
  /** Our transaction id, sent to the gateway and echoed back by it. */
  tranId: string;
  amount: number;
  currency: string;
  description: string;
  customer: { name: string; email: string };
  /** Where the gateway sends the shopper / its server-to-server notice. */
  urls: { success: string; fail: string; cancel: string; ipn: string };
}

export interface VerifyResult {
  outcome: 'PAID' | 'FAILED' | 'CANCELLED' | 'HELD';
  amount?: number;
  currency?: string;
  tranId?: string;
  /** The gateway's own reference for the charge (SSLCommerz bank_tran_id / val_id). */
  gatewayRef?: string;
  reason?: string;
}

export interface PaymentProvider {
  readonly name: 'sslcommerz' | 'sandbox';
  createSession(input: PaymentSessionInput): Promise<{ gatewayUrl: string }>;
  /** Ask the gateway (never trust the browser) whether this return really is a paid charge. */
  verify(payload: Record<string, string>): Promise<VerifyResult>;
}

/**
 * simulated = no payment company is connected yet: "Pay" is recorded as paid straight away (the default).
 * none      = manual billing: plans switch without any payment record.
 */
export type ProviderName = 'none' | 'simulated' | 'sslcommerz' | 'sandbox';

/** Read at call time, so the admin can switch gateway by changing .env and restarting, and tests can set it. */
export function configuredProviderName(): ProviderName {
  const raw = (process.env.PAYMENT_PROVIDER || '').trim().toLowerCase();
  if (raw === 'none') return 'none';
  if (raw === 'sslcommerz') return 'sslcommerz';
  // The sandbox accepts any "payment", so it can never run in production.
  if (raw === 'sandbox' && process.env.NODE_ENV !== 'production') return 'sandbox';
  return 'simulated';
}

export function sslcommerzCredentials() {
  return {
    storeId: (process.env.SSLCOMMERZ_STORE_ID || '').trim(),
    storePassword: (process.env.SSLCOMMERZ_STORE_PASSWORD || '').trim(),
    // Sandbox unless explicitly switched to live.
    live: (process.env.SSLCOMMERZ_LIVE || '').trim().toLowerCase() === 'true',
  };
}

export function getPaymentProvider(): PaymentProvider | null {
  const name = configuredProviderName();
  if (name === 'sandbox') return new SandboxProvider(publicBackendUrl());
  if (name === 'sslcommerz') {
    const creds = sslcommerzCredentials();
    if (!creds.storeId || !creds.storePassword) return null;
    return new SslcommerzProvider(creds);
  }
  return null;
}

export function publicBackendUrl(): string {
  return getValidatedEnv().PUBLIC_BACKEND_URL.replace(/\/+$/, '');
}

export function brandBillingUrl(): string {
  return `${config.brandDashboardUrl.replace(/\/+$/, '')}/dashboard/billing`;
}
