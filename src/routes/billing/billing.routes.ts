import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db } from '../../infrastructure/database.js';
import { authenticateToken } from '../../infrastructure/auth.guard.js';
import { okResponse } from '../../infrastructure/http.js';
import { requirePermission } from '../../modules/rbac/rbac.catalog.js';
import { tenantScopeGuard } from '../../modules/tenants/tenant.scope.js';
import { billingCreditService, CreditChangeError, PlanError } from '../../modules/billing/billing.service.js';
import { CheckoutError, paymentService } from '../../modules/billing/payments/payment.service.js';
import { logger } from '../../infrastructure/logger.js';

const SubscribeSchema = z.object({
  planSlug: z.string().min(2).max(64).transform((v) => v.toUpperCase()),
  billingInterval: z.enum(['MONTHLY', 'ANNUAL']).default('MONTHLY'),
});

const AdminPlanUpsertSchema = z.object({
  id: z.string().min(2).max(64).optional(),
  slug: z
    .string()
    .min(2)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'Slug may only contain letters, numbers, - and _')
    .transform((s) => s.toUpperCase()),
  name: z.string().min(2).max(128),
  description: z.string().default(''),
  monthlyPrice: z.number().nonnegative().max(10_000_000),
  annualPrice: z.number().nonnegative().max(100_000_000),
  currency: z.string().default('BDT').transform(() => 'BDT'),
  trialDays: z.number().int().min(0).default(14),
  publicVisible: z.boolean().default(true),
  entitlements: z
    .array(
      z.object({
        featureKey: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/, 'Feature keys are lowercase letters, numbers and _'),
        state: z.enum(['ENABLED', 'DISABLED', 'LIMIT']),
        limitValue: z.number().int().min(0).nullable().optional(),
      })
    )
    .max(50)
    .default([]),
});

const CreditAdjustSchema = z.object({
  delta: z.number().int().refine((n) => n !== 0, 'Credit delta must be non-zero'),
  promo: z.boolean().default(true),
  reason: z.string().min(4).max(400),
});

/** Recent credit history for responses where history is extra information: log a read failure and return none. */
const ledgerOrEmpty = (tenantId: string, limit: number) =>
  billingCreditService.listLedger(tenantId, limit).catch((err: any) => {
    logger.error({ err: err?.message, tenantId }, 'billing.ledger_read_failed');
    return [];
  });

function planErrorReply(reply: FastifyReply, err: unknown) {
  if (err instanceof PlanError) {
    return reply.status(err.status).send({ error: err.status === 404 ? 'NotFound' : 'Conflict', message: err.message });
  }
  throw err;
}

export async function billingRoutes(app: FastifyInstance) {
  // Public SaaS Plan Catalog
  app.get('/api/v1/plans', async (request: FastifyRequest) => {
    const plans = await billingCreditService.listPlans(false);
    return okResponse({ plans }, request.correlationId);
  });

  // Brand: Get subscription, real-time credit account, ledger, and invoices
  app.get(
    '/api/v1/brand/billing',
    { preHandler: [authenticateToken, tenantScopeGuard, requirePermission('brand:billing', 'manage')] },
    async (request: FastifyRequest) => {
      const tenantId = request.tenant!.id;
      const [plans, credits] = await Promise.all([
        billingCreditService.listPlans(false),
        billingCreditService.getCreditBalance(tenantId),
      ]);
      const subscription = db.getSubscription(tenantId);
      // A history problem must not take the whole billing page down.
      const ledger = await ledgerOrEmpty(tenantId, 50);
      const invoices = billingCreditService.getInvoices(tenantId);

      return okResponse(
        { subscription, credits, ledger, invoices, availablePlans: plans },
        request.correlationId
      );
    }
  );

  // Brand: Subscribe / Upgrade Plan
  app.post(
    '/api/v1/brand/billing/subscribe',
    { preHandler: [authenticateToken, tenantScopeGuard, requirePermission('brand:billing', 'manage')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = SubscribeSchema.safeParse(request.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', message: parsed.error.issues.map((i) => i.message).join('; ') });
      }
      const tenantId = request.tenant!.id;
      const plan = (await billingCreditService.listPlans(false)).find((p) => p.slug === parsed.data.planSlug);
      if (!plan) return reply.status(404).send({ error: 'NotFound', message: 'That plan is not available.' });

      // With a payment gateway on, a paid plan is only granted after the gateway confirms the money.
      const paid = (parsed.data.billingInterval === 'ANNUAL' ? plan.annualPrice : plan.monthlyPrice) > 0;
      if (paid && paymentService.checkoutEnabled()) {
        try {
          const checkout = await paymentService.startPlanCheckout({
            tenantId,
            planSlug: plan.slug,
            billingInterval: parsed.data.billingInterval,
            actorId: request.authUser!.id,
            actorEmail: request.authUser!.email,
            actorName: request.authUser!.name || request.authUser!.email,
            correlationId: request.correlationId,
          });
          if (checkout.mode === 'paid') {
            // Same shape as a direct switch, so existing callers keep working.
            const invoice = billingCreditService.getInvoices(tenantId).find((i) => i.invoiceNo === checkout.invoiceNo);
            return okResponse(
              { ...checkout, subscription: db.getSubscription(tenantId), plan, credits: await billingCreditService.getCreditBalance(tenantId), invoice },
              request.correlationId
            );
          }
          return okResponse(checkout, request.correlationId);
        } catch (err) {
          if (err instanceof CheckoutError) return reply.status(err.status).send({ error: 'CheckoutError', message: err.message });
          throw err;
        }
      }

      // Manual billing mode, or a free plan: switch directly, as before.
      try {
        const res = await billingCreditService.changeTenantPlan({
          tenantId,
          planSlug: plan.slug,
          billingInterval: parsed.data.billingInterval,
          actorId: request.authUser!.id,
          actorRole: request.authUser!.role,
          correlationId: request.correlationId,
        });
        return okResponse({ mode: 'direct', ...res }, request.correlationId);
      } catch (err) {
        return planErrorReply(reply, err);
      }
    }
  );

  // Brand: is online payment available? The billing page uses this to choose its wording.
  app.get(
    '/api/v1/brand/billing/payment-status',
    { preHandler: [authenticateToken, tenantScopeGuard, requirePermission('brand:billing', 'manage')] },
    async (request: FastifyRequest) =>
      okResponse(
        {
          // onlinePayment: a real gateway sends the brand to its page. simulated: "Pay" is accepted at once.
          onlinePayment: paymentService.gatewayEnabled(),
          simulated: paymentService.simulated(),
          hasPaid: await paymentService.hasPaid(request.tenant!.id),
        },
        request.correlationId
      )
  );

  // Admin: Plans CRUD
  app.get(
    '/api/v1/admin/plans',
    { preHandler: [authenticateToken, requirePermission('plans', 'read')] },
    async (request: FastifyRequest) => {
      const plans = await billingCreditService.listPlans(true);
      return okResponse({ plans }, request.correlationId);
    }
  );

  app.post(
    '/api/v1/admin/plans',
    { preHandler: [authenticateToken, requirePermission('plans', 'write')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = AdminPlanUpsertSchema.safeParse(request.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', message: parsed.error.issues.map((i) => i.message).join('; ') });
      }
      const slug = parsed.data.slug;
      try {
        const plan = await billingCreditService.upsertPlan(
          { ...parsed.data, id: parsed.data.id || `plan_${slug.toLowerCase()}`, slug } as any,
          request.authUser!.id,
          request.authUser!.role,
          request.correlationId
        );
        return reply.status(201).send(okResponse({ plan }, request.correlationId));
      } catch (err) {
        return planErrorReply(reply, err);
      }
    }
  );

  app.delete(
    '/api/v1/admin/plans/:id',
    { preHandler: [authenticateToken, requirePermission('plans', 'write')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      try {
        await billingCreditService.deletePlan(id, request.authUser!.id, request.authUser!.role, request.correlationId);
        return okResponse({ deleted: id }, request.correlationId);
      } catch (err) {
        return planErrorReply(reply, err);
      }
    }
  );

  // Admin: Subscriptions list & plan update
  app.get(
    '/api/v1/admin/subscriptions',
    { preHandler: [authenticateToken, requirePermission('billing', 'read')] },
    async (request: FastifyRequest) => {
      const tenants = db.getTenants();
      const rows = await Promise.all(
        tenants.map(async (t) => ({
          tenantId: t.id,
          tenantName: t.name,
          tenantStatus: t.status,
          subscription: db.getSubscription(t.id),
          credits: await billingCreditService.getCreditBalance(t.id),
        }))
      );
      return okResponse({ subscriptions: rows }, request.correlationId);
    }
  );

  app.patch(
    '/api/v1/admin/subscriptions/:tenantId',
    { preHandler: [authenticateToken, requirePermission('billing', 'write')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { tenantId } = request.params as { tenantId: string };
      const parsed = SubscribeSchema.safeParse(request.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', message: parsed.error.issues.map((i) => i.message).join('; ') });
      }
      if (!db.getTenantById(tenantId)) {
        return reply.status(404).send({ error: 'NotFound', message: 'Tenant not found.' });
      }
      try {
        const res = await billingCreditService.changeTenantPlan({
          tenantId,
          planSlug: parsed.data.planSlug,
          billingInterval: parsed.data.billingInterval,
          actorId: request.authUser!.id,
          actorRole: request.authUser!.role,
          correlationId: request.correlationId,
        });
        return okResponse(res, request.correlationId);
      } catch (err) {
        return planErrorReply(reply, err);
      }
    }
  );

  // Admin: Manual or Promotional Credit Adjustment with Immutable Ledger & Audit
  app.post(
    '/api/v1/admin/tenants/:id/credits/grant',
    { preHandler: [authenticateToken, requirePermission('billing', 'write')] },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };
      const parsed = CreditAdjustSchema.safeParse(request.body || {});
      if (!parsed.success) {
        return reply.status(400).send({ error: 'ValidationError', message: parsed.error.issues.map((i) => i.message).join('; ') });
      }
      if (!db.getTenantById(id)) {
        return reply.status(404).send({ error: 'NotFound', message: 'Tenant not found.' });
      }
      let account;
      try {
        account = await billingCreditService.adjustCredits({
          tenantId: id,
          delta: parsed.data.delta,
          promo: parsed.data.promo,
          reason: parsed.data.reason,
          actorId: request.authUser!.id,
          actorRole: request.authUser!.role,
          correlationId: request.correlationId,
        });
      } catch (err) {
        if (err instanceof CreditChangeError) return reply.status(409).send({ error: 'Conflict', message: err.message });
        throw err;
      }
      // The grant is already saved: failing to read history back must not report it as failed.
      return okResponse({ account, ledger: await ledgerOrEmpty(id, 10) }, request.correlationId);
    }
  );

  app.get(
    '/api/v1/admin/billing/ledger',
    { preHandler: [authenticateToken, requirePermission('billing', 'read')] },
    async (request: FastifyRequest) => {
      const tenantId = (request.query as any)?.tenantId;
      return okResponse(
        {
          ledger: await billingCreditService.listLedger(typeof tenantId === 'string' ? tenantId : undefined, 100),
          invoices: billingCreditService.getInvoices(typeof tenantId === 'string' ? tenantId : undefined).slice(0, 100),
        },
        request.correlationId
      );
    }
  );
}

