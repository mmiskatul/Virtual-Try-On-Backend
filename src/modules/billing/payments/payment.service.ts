import { logger } from '../../../infrastructure/logger.js';
import { recordAudit } from '../../audit/audit.service.js';
import { billingCreditService, planPrice } from '../billing.service.js';
import {
  PaymentDto, claimPaid, findPaymentByTranId, listPayments, newPaymentId, savePayment, tranIdFor,
} from './payment.store.js';
import { brandBillingUrl, configuredProviderName, getPaymentProvider, publicBackendUrl, PaymentProvider } from './provider.js';

export class CheckoutError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export type ReturnKind = 'success' | 'fail' | 'cancel' | 'ipn';

const STATUS_FOR_REDIRECT: Record<string, string> = { PAID: 'success', FAILED: 'failed', CANCELLED: 'cancelled', HELD: 'held', PENDING: 'pending' };

export function redirectUrlFor(payment: PaymentDto | undefined): string {
  const status = payment ? STATUS_FOR_REDIRECT[payment.status] || 'failed' : 'failed';
  const ref = payment ? `&ref=${encodeURIComponent(payment.id)}` : '';
  return `${brandBillingUrl()}?payment=${status}${ref}`;
}

export const paymentService = {
  /** True when a real gateway is configured (shoppers are sent to its payment page). */
  gatewayEnabled(): boolean {
    return getPaymentProvider() !== null;
  },

  /** True while no payment company is connected: "Pay" is recorded as paid immediately. */
  simulated(): boolean {
    return configuredProviderName() === 'simulated';
  },

  /** Paid plans go through checkout (real or simulated); only manual billing ('none') skips it. */
  checkoutEnabled(): boolean {
    return configuredProviderName() !== 'none';
  },

  /** Has this shop paid for anything? A paid payment, or a paid invoice (admin-created shops get one). */
  async hasPaid(tenantId: string): Promise<boolean> {
    if ((await listPayments({ tenantId, status: 'PAID' }, 1)).length > 0) return true;
    return (await billingCreditService.listInvoicesDurable()).some((i) => i.tenantId === tenantId && i.status === 'PAID');
  },

  /** Starts a hosted checkout for a plan. Nothing about the subscription changes until the gateway confirms. */
  async startPlanCheckout(input: {
    tenantId: string;
    planSlug: string;
    billingInterval: 'MONTHLY' | 'ANNUAL';
    actorId: string;
    actorEmail: string;
    actorName: string;
    correlationId?: string;
  }): Promise<
    | { mode: 'redirect'; paymentId: string; gatewayUrl: string; amount: number; currency: string }
    | { mode: 'paid'; paymentId: string; amount: number; currency: string; invoiceNo?: string }
  > {
    const simulated = this.simulated();
    const provider = getPaymentProvider();
    if (!provider && !simulated) throw new CheckoutError('Online payment is not enabled.', 503);

    const plan = (await billingCreditService.listPlans(false)).find((p) => p.slug === input.planSlug);
    if (!plan) throw new CheckoutError('That plan is not available.', 404);
    const price = planPrice(plan, input.billingInterval);
    if (price.total <= 0) throw new CheckoutError('This plan is free: switch to it directly.', 400);

    const paymentId = newPaymentId();
    const tranId = tranIdFor(paymentId);
    const payment: PaymentDto = {
      id: paymentId,
      tenantId: input.tenantId,
      provider: provider?.name ?? 'simulated',
      providerRef: tranId,
      amount: price.total,
      currency: plan.currency,
      status: 'PENDING',
      metadata: {
        purpose: 'PLAN',
        planSlug: plan.slug,
        planName: plan.name,
        billingInterval: input.billingInterval,
        subtotal: price.subtotal,
        taxAmount: price.taxAmount,
        requestedBy: input.actorId,
      },
      createdAt: new Date().toISOString(),
    };
    await savePayment(payment);

    if (!provider) {
      // No payment company yet: the payment is accepted on the spot and goes through the same activation as a real one.
      const done = await this.activate(payment, `simulated_${tranId}`);
      if (done.metadata.activationError) throw new CheckoutError('Payment was recorded but the plan could not be switched. Please contact support.', 500);
      return { mode: 'paid', paymentId, amount: price.total, currency: plan.currency, invoiceNo: done.metadata.invoiceNo };
    }

    const base = `${publicBackendUrl()}/api/v1/payments/${provider.name}`;
    try {
      const { gatewayUrl } = await provider.createSession({
        paymentId,
        tranId,
        amount: price.total,
        currency: plan.currency,
        description: `${plan.name} (${input.billingInterval.toLowerCase()})`,
        customer: { name: input.actorName, email: input.actorEmail },
        urls: { success: `${base}/success`, fail: `${base}/fail`, cancel: `${base}/cancel`, ipn: `${base}/ipn` },
      });
      await recordAudit({
        actorId: input.actorId, actorRole: 'BRAND', tenantId: input.tenantId, action: 'PAYMENT_CHECKOUT_STARTED',
        entity: 'Payment', entityId: paymentId, correlationId: input.correlationId,
        details: { planSlug: plan.slug, total: price.total, provider: provider.name },
      });
      return { mode: 'redirect', paymentId, gatewayUrl, amount: price.total, currency: plan.currency };
    } catch (err: any) {
      await savePayment({ ...payment, status: 'FAILED', failureReason: String(err?.message || err).slice(0, 300) });
      logger.error({ err: err?.message, paymentId }, 'payments.session_failed');
      throw new CheckoutError('The payment gateway could not start the checkout. Please try again.', 502);
    }
  },

  /**
   * Handles the shopper coming back from the gateway, or the gateway's own server notice. The browser's word is never
   * trusted: a paid result always comes from the provider's verify() call and its amount is checked against ours.
   */
  async handleReturn(provider: PaymentProvider, kind: ReturnKind, payload: Record<string, string>): Promise<PaymentDto | undefined> {
    const tranId = payload.tran_id || '';
    const payment = tranId ? await findPaymentByTranId(tranId) : undefined;
    if (!payment) {
      logger.warn({ tranId, kind }, 'payments.return_unknown_transaction');
      return undefined;
    }
    if (payment.status === 'PAID') return payment;

    const wantsVerify = kind === 'success' || kind === 'ipn' || Boolean(payload.val_id) || provider.name === 'sandbox';
    let outcome: 'PAID' | 'FAILED' | 'CANCELLED' | 'HELD' = kind === 'cancel' ? 'CANCELLED' : 'FAILED';
    let reason: string | undefined = kind === 'fail' ? payload.error || 'Payment failed at the gateway.' : undefined;
    let gatewayRef: string | undefined;

    if (wantsVerify) {
      try {
        const verdict = await provider.verify({ ...payload, amount: payload.amount ?? String(payment.amount), currency: payload.currency ?? payment.currency });
        outcome = verdict.outcome;
        reason = verdict.reason;
        gatewayRef = verdict.gatewayRef;
        if (outcome === 'PAID') {
          const wrongTran = verdict.tranId && verdict.tranId !== payment.providerRef;
          const wrongAmount = verdict.amount !== undefined && Math.abs(verdict.amount - payment.amount) > 0.01;
          const wrongCurrency = verdict.currency && verdict.currency !== payment.currency;
          if (wrongTran || wrongAmount || wrongCurrency) {
            outcome = 'FAILED';
            reason = 'Gateway reported a different transaction, amount or currency than we asked for.';
            logger.error({ paymentId: payment.id, verdict }, 'payments.verification_mismatch');
          }
        }
      } catch (err: any) {
        // The gateway could not be reached: stay pending so the IPN or a retry can still finish it.
        logger.error({ err: err?.message, paymentId: payment.id }, 'payments.verify_unreachable');
        return payment;
      }
    }

    if (outcome === 'PAID') return this.activate(payment, gatewayRef);

    const updated: PaymentDto = { ...payment, status: outcome, failureReason: reason };
    await savePayment(updated);
    await recordAudit({
      actorId: 'system', actorRole: 'SYSTEM', tenantId: payment.tenantId,
      action: outcome === 'CANCELLED' ? 'PAYMENT_CANCELLED' : outcome === 'HELD' ? 'PAYMENT_HELD' : 'PAYMENT_FAILED',
      entity: 'Payment', entityId: payment.id, details: { reason, planSlug: payment.metadata.planSlug, amount: payment.amount },
    });
    return updated;
  },

  async activate(payment: PaymentDto, gatewayRef?: string): Promise<PaymentDto> {
    const claimed = await claimPaid(payment.id, { gatewayRef, paidAt: new Date().toISOString() });
    if (!claimed) return (await findPaymentByTranId(payment.providerRef)) || payment; // someone else already did it
    try {
      const res = await billingCreditService.changeTenantPlan({
        tenantId: claimed.tenantId,
        planSlug: claimed.metadata.planSlug,
        billingInterval: claimed.metadata.billingInterval,
        actorId: claimed.metadata.requestedBy,
        actorRole: 'BRAND',
        paymentId: claimed.id,
      });
      const done = { ...claimed, metadata: { ...claimed.metadata, invoiceNo: res.invoice.invoiceNo } };
      await savePayment(done);
      await recordAudit({
        actorId: 'system', actorRole: 'SYSTEM', tenantId: claimed.tenantId, action: 'PAYMENT_SUCCEEDED',
        entity: 'Payment', entityId: claimed.id, details: { planSlug: claimed.metadata.planSlug, amount: claimed.amount, invoiceNo: res.invoice.invoiceNo },
      });
      return done;
    } catch (err: any) {
      // Money is taken but the plan did not switch. Keep it visible for an admin instead of losing it.
      logger.error({ err: err?.message, paymentId: claimed.id }, 'payments.activation_failed_after_payment');
      const broken = { ...claimed, metadata: { ...claimed.metadata, activationError: String(err?.message || err).slice(0, 300) } };
      await savePayment(broken);
      await recordAudit({
        actorId: 'system', actorRole: 'SYSTEM', tenantId: claimed.tenantId, action: 'PAYMENT_ACTIVATION_FAILED',
        entity: 'Payment', entityId: claimed.id, details: { error: broken.metadata.activationError },
      });
      return broken;
    }
  },
};

