import { PaymentProvider, PaymentSessionInput, VerifyResult } from './provider.js';

/**
 * Local stand-in for a gateway (development and tests only; provider.ts refuses it in production).
 * It sends the shopper to a page on this backend with "Pay" and "Fail" buttons.
 */
export class SandboxProvider implements PaymentProvider {
  readonly name = 'sandbox' as const;
  constructor(private readonly backendUrl: string) {}

  async createSession(input: PaymentSessionInput): Promise<{ gatewayUrl: string }> {
    return { gatewayUrl: `${this.backendUrl}/api/v1/payments/sandbox/${encodeURIComponent(input.paymentId)}` };
  }

  async verify(payload: Record<string, string>): Promise<VerifyResult> {
    const result = payload.sandbox_result;
    const base = {
      amount: payload.amount ? Number(payload.amount) : undefined,
      currency: payload.currency,
      tranId: payload.tran_id,
      gatewayRef: `sandbox_${payload.tran_id}`,
    };
    if (result === 'paid') return { ...base, outcome: 'PAID' };
    if (result === 'cancelled') return { ...base, outcome: 'CANCELLED' };
    return { ...base, outcome: 'FAILED', reason: 'Sandbox payment declined.' };
  }
}
