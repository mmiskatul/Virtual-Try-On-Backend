import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { authenticateToken } from '../../infrastructure/auth.guard.js';
import { okResponse } from '../../infrastructure/http.js';
import { requirePermission } from '../../modules/rbac/rbac.catalog.js';
import { db } from '../../infrastructure/database.js';
import { getPaymentProvider, configuredProviderName } from '../../modules/billing/payments/provider.js';
import { paymentService, redirectUrlFor, ReturnKind } from '../../modules/billing/payments/payment.service.js';
import { findPaymentById, listPayments } from '../../modules/billing/payments/payment.store.js';

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

/** Gateway callbacks arrive as form posts (SSLCommerz) or query strings; flatten both into one string map. */
function flatten(request: FastifyRequest): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (src: unknown) => {
    if (!src || typeof src !== 'object') return;
    for (const [k, v] of Object.entries(src as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') out[k] = String(v).slice(0, 2000);
    }
  };
  add(request.query);
  add(request.body);
  return out;
}

export async function paymentRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, Object.fromEntries(new URLSearchParams(String(body))));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  // Gateway return / notice endpoints. Public by necessity: trust comes from the provider's own verification call.
  const handle = (kind: ReturnKind) => async (request: FastifyRequest, reply: FastifyReply) => {
    const { provider: name } = request.params as { provider: string };
    const provider = getPaymentProvider();
    if (!provider || provider.name !== name || name === 'sandbox') return reply.status(404).send({ error: 'NotFound' });
    const payment = await paymentService.handleReturn(provider, kind, flatten(request));
    if (kind === 'ipn') return reply.status(200).send({ received: true }); // gateways want a plain 200
    return reply.redirect(redirectUrlFor(payment), 303);
  };
  for (const kind of ['success', 'fail', 'cancel', 'ipn'] as ReturnKind[]) {
    app.post(`/api/v1/payments/:provider/${kind}`, handle(kind));
    if (kind !== 'ipn') app.get(`/api/v1/payments/:provider/${kind}`, handle(kind));
  }

  // Sandbox gateway page (development and tests only; configuredProviderName() is never 'sandbox' in production).
  app.get('/api/v1/payments/sandbox/:paymentId', async (request: FastifyRequest, reply: FastifyReply) => {
    if (configuredProviderName() !== 'sandbox') return reply.status(404).send({ error: 'NotFound' });
    const payment = await findPaymentById((request.params as { paymentId: string }).paymentId);
    if (!payment) return reply.status(404).send({ error: 'NotFound' });
    const action = `/api/v1/payments/sandbox/${encodeURIComponent(payment.id)}/complete`;
    const btn = (result: string, label: string) =>
      `<form method="post" action="${action}" style="display:inline"><input type="hidden" name="result" value="${result}"><button>${label}</button></form>`;
    return reply.type('text/html').send(
      `<!doctype html><meta charset="utf-8"><title>Sandbox gateway</title><body style="font-family:sans-serif;max-width:420px;margin:60px auto">` +
        `<h2>Sandbox payment</h2><p>${esc(payment.metadata.planName)} (${esc(payment.metadata.billingInterval)})<br><b>${payment.amount.toFixed(2)} ${esc(payment.currency)}</b></p>` +
        `${btn('paid', 'Pay')} ${btn('failed', 'Fail')} ${btn('cancelled', 'Cancel')}<p style="color:#888">Development only: no money moves.</p></body>`
    );
  });
  app.post('/api/v1/payments/sandbox/:paymentId/complete', async (request: FastifyRequest, reply: FastifyReply) => {
    const provider = getPaymentProvider();
    if (!provider || provider.name !== 'sandbox') return reply.status(404).send({ error: 'NotFound' });
    const payment = await findPaymentById((request.params as { paymentId: string }).paymentId);
    if (!payment) return reply.status(404).send({ error: 'NotFound' });
    const result = String((request.body as any)?.result || 'failed');
    const done = await paymentService.handleReturn(provider, result === 'paid' ? 'success' : result === 'cancelled' ? 'cancel' : 'fail', {
      tran_id: payment.providerRef,
      sandbox_result: result,
    });
    return reply.redirect(redirectUrlFor(done), 303);
  });

  // Brand: look up one of its own payments (the billing page calls this after returning from the gateway).
  app.get(
    '/api/v1/brand/billing/payments/:id',
    { preHandler: [authenticateToken, requirePermission('brand:billing', 'manage')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const payment = await findPaymentById((request.params as { id: string }).id);
      const tenantId = request.authUser?.tenantId;
      if (!payment || !tenantId || payment.tenantId !== tenantId) return reply.status(404).send({ error: 'NotFound' });
      const { metadata, ...rest } = payment;
      return okResponse({ payment: { ...rest, planName: metadata.planName, planSlug: metadata.planSlug, invoiceNo: metadata.invoiceNo } }, request.correlationId);
    }
  );

  // Admin: every payment attempt, newest first, so failed ones are visible.
  app.get(
    '/api/v1/admin/payments',
    { preHandler: [authenticateToken, requirePermission('billing', 'read')] },
    async (request: FastifyRequest) => {
      const q = request.query as { status?: string; tenantId?: string };
      const payments = await listPayments({ status: q.status, tenantId: q.tenantId });
      return okResponse(
        {
          gateway: { provider: configuredProviderName(), ready: paymentService.gatewayEnabled() },
          payments: payments.map((p) => ({ ...p, tenantName: db.getTenantById(p.tenantId)?.name || p.tenantId })),
        },
        request.correlationId
      );
    }
  );
}
