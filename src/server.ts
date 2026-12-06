import fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './infrastructure/config.js';
import { observability } from './infrastructure/observability.js';
import { sanitizeObject } from './infrastructure/sanitization.js';
import { resolveCorrelationId } from './infrastructure/http.js';
import { globalErrorHandler, notFoundHandler } from './infrastructure/errors.js';
import { registerRateLimiting } from './infrastructure/rate_limiting.js';

// Route handlers
import { systemRoutes } from './routes/system.routes.js';
import { storageRoutes } from './routes/storage.routes.js';
import { brandAuthRoutes } from './routes/brand/auth.routes.js';
import { brandProductRoutes } from './routes/brand/product.routes.js';
import { brandCatalogExtRoutes } from './routes/brand/catalog_ext.routes.js';
import { brandInventoryRoutes } from './routes/brand/inventory.routes.js';
import { brandOrderRoutes } from './routes/brand/order.routes.js';
import { brandStorefrontRoutes } from './routes/brand/storefront.routes.js';
import { brandProfileRoutes } from './routes/brand/profile.routes.js';
import { brandUploadRoutes } from './routes/brand/upload.routes.js';
import { brandOverviewRoutes } from './routes/brand/overview.routes.js';
import { brandTryOnConfigRoutes } from './routes/brand/tryon_config.routes.js';
import { brandCustomerRoutes } from './routes/brand/customers.routes.js';
import { brandDiscountRoutes } from './routes/brand/discounts.routes.js';
import { brandReportRoutes } from './routes/brand/reports.routes.js';
import { brandStoreSettingsRoutes } from './routes/brand/store_settings.routes.js';
import { brandTeamRoutes } from './routes/brand/team.routes.js';
import { brandDeveloperRoutes } from './routes/brand/developer.routes.js';
import { publicApiRoutes } from './routes/public/public_api.routes.js';
import { wireWebhookEvents } from './modules/developer/webhooks.js';

import { marketplaceCatalogRoutes } from './routes/marketplace/catalog.routes.js';
import { marketplaceCatalogV2Routes } from './routes/marketplace/catalog_v2.routes.js';
import { marketplaceCheckoutRoutes } from './routes/marketplace/checkout.routes.js';
import { marketplaceTryOnRoutes } from './routes/marketplace/try_on.routes.js';
import { asyncTryOnRoutes } from './routes/tryon/async_tryon.routes.js';
import { commerceEngagementRoutes } from './routes/commerce/engagement.routes.js';
import { customerAuthRoutes } from './routes/marketplace/auth.routes.js';

import { adminAuthRoutes } from './routes/admin/auth.routes.js';
import { adminTenantRoutes } from './routes/admin/tenant.routes.js';
import { adminUsageRoutes } from './routes/admin/usage.routes.js';
import { adminAnalyticsRoutes } from './routes/admin/analytics.routes.js';
import { adminAuditRoutes } from './routes/admin/audit.routes.js';
import { adminTelemetryRoutes } from './routes/admin/telemetry.routes.js';
import { adminAiEngineRoutes } from './routes/admin/ai_engine.routes.js';
import { adminInfrastructureRoutes } from './routes/admin/infrastructure.routes.js';
import { adminControlPlaneRoutes } from './routes/admin/control_plane.routes.js';
import { sessionRbacRoutes } from './routes/auth/session_rbac.routes.js';
import { billingRoutes } from './routes/billing/billing.routes.js';
import { paymentRoutes } from './routes/billing/payment.routes.js';

export type AppDomain = 'brand' | 'marketplace' | 'admin' | 'all';

export function createApp(domain: AppDomain = 'all'): FastifyInstance {
  wireWebhookEvents(); // once per process: webhooks react to order and stock events
  const app = fastify({
    logger: false,
    trustProxy: config.trustProxy,
    bodyLimit: 10 * 1024 * 1024 // 10MB
  });

  // Throttling (per-IP, plus stricter limits on auth and anonymous try-on routes)
  registerRateLimiting(app);

  // CORS Configuration
  app.register(cors, {
    // Allowed origins come from CORS_ORIGINS in .env; if empty, any origin is allowed (development only).
    origin: config.corsOrigins.length > 0 ? config.corsOrigins : true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Idempotency-Key',
      'x-idempotency-key',
      'x-try-on-token',
      'X-View-As-Session',
      'X-Correlation-Id',
      'X-Auth-Portal',
      'X-Auth-Transport',
    ]
  });

  // JWT Plugin (fail closed when JWT_SECRET is absent)
  if (!config.jwtSecret || config.jwtSecret.length < 16) {
    throw new Error('Missing or weak JWT_SECRET. Configure a >= 16 char JWT_SECRET in backend/.env.');
  }
  app.register(jwt, {
    secret: config.jwtSecret
  });

  // Multipart Form Data Plugin
  app.register(multipart, {
    limits: {
      fileSize: 10 * 1024 * 1024 // 10MB
    }
  });

  // OpenAPI 3.1 / Swagger Documentation
  if (config.enableDocs) {
    app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'Multi-Tenant Virtual Try-On SaaS API',
          version: '2.1.0',
          description: 'Unified Fastify 5 platform API for Customer Marketplace, Brand Dashboard, and Super Admin Control Plane.',
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: 'http',
              scheme: 'bearer',
              bearerFormat: 'JWT',
            },
          },
        },
      },
    });
    app.register(swaggerUi, {
      routePrefix: '/docs',
    });

  }

  // Observability & Correlation Hooks
  app.addHook('onRequest', async (request, reply) => {
    request.correlationId = resolveCorrelationId(request);
    reply.header('x-correlation-id', request.correlationId);
    observability.trackRequestStart();
  });

  app.addHook('onResponse', async (_req, reply) => {
    observability.trackRequestEnd(reply.statusCode);
  });

  // Browser protections on every response.
  app.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (process.env.NODE_ENV === 'production') {
      reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    return payload;
  });

  // CSRF guard: a browser request that changes data and carries login cookies must come from an allowed site.
  // (Requests without an Origin header, such as servers and API keys, are not browser form posts.)
  app.addHook('onRequest', async (request, reply) => {
    if (config.corsOrigins.length === 0) return; // development: no allow-list configured
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
    const origin = request.headers.origin;
    if (!origin || !request.headers.cookie) return;
    if (!config.corsOrigins.includes(origin)) {
      return reply.status(403).send({ error: 'Forbidden', code: 'CROSS_SITE_BLOCKED', message: 'This request came from a site that is not allowed.' });
    }
  });

  // Input Sanitization Hook
  app.addHook('preValidation', async (request) => {
    if (
      request.body &&
      typeof request.body === 'object' &&
      !Buffer.isBuffer(request.body) &&
      !(request.isMultipart && request.isMultipart())
    ) {
      request.body = sanitizeObject(request.body);
    }
  });

  // Global Error & 404 Handlers
  app.setErrorHandler(globalErrorHandler);
  app.setNotFoundHandler(notFoundHandler);

  // Mount System, Private Signed Storage, and Unified Auth Session/RBAC Routes (Always available)
  app.register(systemRoutes);
  app.register(storageRoutes);
  app.register(sessionRbacRoutes);
  app.register(billingRoutes);
  app.register(paymentRoutes);

  // Mount Domain Routes
  if (domain === 'brand' || domain === 'all') {
    app.register(brandAuthRoutes);
    app.register(brandProductRoutes);
    app.register(brandCatalogExtRoutes);
    app.register(brandInventoryRoutes);
    app.register(brandOrderRoutes);
    app.register(brandStorefrontRoutes);
    app.register(brandProfileRoutes);
    app.register(brandUploadRoutes);
    app.register(brandOverviewRoutes);
    app.register(brandTryOnConfigRoutes);
    app.register(brandCustomerRoutes);
    app.register(brandDiscountRoutes);
    app.register(brandReportRoutes);
    app.register(brandStoreSettingsRoutes);
    app.register(brandTeamRoutes);
    app.register(brandDeveloperRoutes);
    app.register(publicApiRoutes);
  }

  if (domain === 'marketplace' || domain === 'all') {
    app.register(marketplaceCatalogRoutes);
    app.register(marketplaceCatalogV2Routes);
    app.register(marketplaceCheckoutRoutes);
    app.register(marketplaceTryOnRoutes);
    app.register(asyncTryOnRoutes);
    app.register(commerceEngagementRoutes);
    app.register(customerAuthRoutes);
  }

  if (domain === 'admin' || domain === 'all') {
    app.register(adminAuthRoutes);
    app.register(adminTenantRoutes);
    app.register(adminUsageRoutes);
    app.register(adminAnalyticsRoutes);
    app.register(adminAuditRoutes);
    app.register(adminTelemetryRoutes);
    app.register(adminAiEngineRoutes);
    app.register(adminInfrastructureRoutes);
    app.register(adminControlPlaneRoutes);
  }

  return app;
}
