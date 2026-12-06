import { PaymentProvider, PaymentSessionInput, VerifyResult } from './provider.js';

const SANDBOX = 'https://sandbox.sslcommerz.com';
const LIVE = 'https://securepay.sslcommerz.com';

/**
 * SSLCommerz hosted checkout (cards, bKash, Nagad, Rocket, net banking, all in BDT).
 * Flow: createSession -> shopper pays on SSLCommerz -> gateway POSTs back -> verify() asks the validation API.
 */
export class SslcommerzProvider implements PaymentProvider {
  readonly name = 'sslcommerz' as const;
  private readonly base: string;

  constructor(private readonly creds: { storeId: string; storePassword: string; live: boolean }) {
    this.base = creds.live ? LIVE : SANDBOX;
  }

  async createSession(input: PaymentSessionInput): Promise<{ gatewayUrl: string }> {
    const body = new URLSearchParams({
      store_id: this.creds.storeId,
      store_passwd: this.creds.storePassword,
      total_amount: input.amount.toFixed(2),
      currency: input.currency,
      tran_id: input.tranId,
      success_url: input.urls.success,
      fail_url: input.urls.fail,
      cancel_url: input.urls.cancel,
      ipn_url: input.urls.ipn,
      cus_name: input.customer.name || 'Customer',
      cus_email: input.customer.email,
      cus_add1: 'N/A',
      cus_city: 'Dhaka',
      cus_country: 'Bangladesh',
      cus_phone: '01700000000',
      shipping_method: 'NO',
      num_of_item: '1',
      product_name: input.description,
      product_category: 'Subscription',
      product_profile: 'non-physical-goods',
      value_a: input.paymentId,
    });
    const res = await fetch(`${this.base}/gwprocess/v4/api.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(15_000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (json?.status !== 'SUCCESS' || !json?.GatewayPageURL) {
      throw new Error(`SSLCommerz refused the session: ${json?.failedreason || res.status}`);
    }
    return { gatewayUrl: String(json.GatewayPageURL) };
  }

  async verify(payload: Record<string, string>): Promise<VerifyResult> {
    const valId = payload.val_id;
    if (!valId) return { outcome: 'FAILED', reason: 'No validation id from the gateway.' };
    const url =
      `${this.base}/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(valId)}` +
      `&store_id=${encodeURIComponent(this.creds.storeId)}&store_passwd=${encodeURIComponent(this.creds.storePassword)}&format=json`;
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
    const json: any = await res.json().catch(() => ({}));
    const status = String(json?.status || '').toUpperCase();
    const base = {
      amount: Number(json?.currency_amount ?? json?.amount),
      currency: String(json?.currency_type || json?.currency || ''),
      tranId: String(json?.tran_id || ''),
      gatewayRef: String(json?.bank_tran_id || valId),
    };
    if (status === 'VALID' || status === 'VALIDATED') {
      // risk_level 1 = the gateway flagged the charge as risky and is holding it.
      if (String(json?.risk_level) === '1') return { ...base, outcome: 'HELD', reason: 'Flagged risky by the gateway.' };
      return { ...base, outcome: 'PAID' };
    }
    if (status === 'CANCELLED') return { ...base, outcome: 'CANCELLED' };
    return { ...base, outcome: 'FAILED', reason: json?.error || `Gateway status ${status || 'unknown'}` };
  }
}
