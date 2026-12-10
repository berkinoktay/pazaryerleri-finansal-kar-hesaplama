import { OpenAPIHono, createRoute, z } from '@hono/zod-openapi';
import { Scalar } from '@scalar/hono-api-reference';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';

import { RATE_LIMITS } from './config/rate-limits';
import { authMiddleware } from './middleware/auth.middleware';
import { platformAdminMiddleware } from './middleware/platform-admin.middleware';
import { rateLimit } from './middleware/rate-limit.middleware';
import { requestIdMiddleware } from './middleware/request-id.middleware';
import { createSubApp } from './lib/create-hono-app';
import { problemDetailsResponse } from './lib/problem-details';
import { bearerAuthScheme } from './openapi';
import adminRoutes from './routes/admin/index';
import claimRoutes from './routes/claims/index';
import commissionRateRoutes from './routes/commission-rates/index';
import commissionTariffRoutes from './routes/commission-tariffs/index';
import plusCommissionTariffRoutes from './routes/plus-commission-tariffs/index';
import advantageTariffRoutes from './routes/advantage-tariffs/index';
import flashProductRoutes from './routes/flash-products/index';
import discountListRoutes from './routes/discount-lists/index';
import marketplaceCampaignRoutes from './routes/marketplace-campaigns/index';
import costProfileRoutes from './routes/cost-profiles/index';
import costProfileAttachmentRoutes from './routes/cost-profile-attachments/index';
import quickCostRoutes from './routes/quick-costs/index';
import livePerformanceRoutes from './routes/live-performance/index';
import orderRoutes from './routes/orders/index';
import productPricingRoutes from './routes/product-pricing/index';
import productsSubRoutes from './routes/products/index';
import profitSettingsRoutes from './routes/profit-settings/index';
import shippingRoutes from './routes/shipping/index';
import variantRoutes from './routes/variants/index';
import meRoutes from './routes/me.routes';
import memberRoutes from './routes/member.routes';
import organizationRoutes from './routes/organization.routes';
import productRoutes from './routes/product.routes';
import storeRoutes from './routes/store.routes';
import syncLogRoutes from './routes/sync-log.routes';
import trendyolWebhookRoutes from './routes/webhooks/trendyol-orders.routes';

/**
 * Builds the Hono application without side effects.
 *
 * Both the runtime entry (`index.ts`, which calls `serve()`) and tooling
 * (tests, `scripts/dump-openapi.ts`) call this factory. Keeping it free of
 * side effects means importing `app.ts` never binds a port — essential for
 * integration tests that use `app.request(...)` and for the build-time
 * OpenAPI dump that would otherwise duplicate route registration.
 */
export function createApp(): OpenAPIHono {
  const app = createSubApp().basePath('/v1');

  // Stamp every request with an X-Request-Id header (echoed if client
  // supplied one, generated otherwise). Must run first so logger() +
  // error responses can reference the same correlation id.
  app.use('*', requestIdMiddleware);
  app.use('*', logger());
  // `exposeHeaders`: by default the browser hides all but the CORS-safelisted
  // response headers from cross-origin JS (the web app is a different origin than
  // this API). File-download routes set `Content-Disposition` with the filename;
  // without exposing it the frontend reads `null` and mis-names the download (e.g.
  // a `.zip` saved as `.xlsx` → "corrupt file"). `X-Request-Id` is exposed so the
  // client can surface the support/correlation id. `Retry-After` (on a 429 and on the
  // 503 AUTH_UNAVAILABLE) is exposed so the web can read it into
  // `ApiError.retryAfterSeconds`; the sync cooldown uses it on a 429.
  app.use('*', cors({ exposeHeaders: ['Content-Disposition', 'X-Request-Id', 'Retry-After'] }));

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', bearerAuthScheme);

  // Domain errors thrown anywhere downstream map to RFC 7807 ProblemDetails
  // responses here. The `code` field is SCREAMING_SNAKE_CASE and stable —
  // the frontend translates it to i18n strings. Unknown errors collapse to
  // a generic 500 that never leaks internals to the client.
  app.onError((err, c) => problemDetailsResponse(err, c));

  const healthRoute = createRoute({
    method: 'get',
    path: '/health',
    tags: ['System'],
    summary: 'Health check',
    description: 'Returns 200 when the service is up. Public endpoint, no auth required.',
    responses: {
      200: {
        content: {
          'application/json': {
            schema: z.object({ status: z.literal('ok') }).openapi('HealthResponse'),
          },
        },
        description: 'Service is healthy',
      },
    },
  });

  // ─── Public routes (mounted BEFORE authMiddleware) ──────────────────
  // Health check is public so load balancers don't need to present a JWT.
  app.openapi(healthRoute, (c) => c.json({ status: 'ok' as const }, 200));

  // Spec + Scalar docs UI — dev/staging only, and also public (they
  // document the API for developers, not end users). Fail-closed:
  // an unset or typo NODE_ENV ('prod', 'dev', '') keeps docs OFF.
  // env.ts already throws on typos at boot, but this explicit allowlist
  // is defense-in-depth for any code path that imports app.ts without
  // first calling validateRequiredEnv() (e.g. ad-hoc tooling).
  const nodeEnv = process.env['NODE_ENV'];
  const docsEnabled = nodeEnv === 'development' || nodeEnv === 'staging';
  if (docsEnabled) {
    app.doc31('/openapi.json', {
      openapi: '3.1.0',
      info: {
        title: 'PazarSync API',
        version: '1.0.0',
        description:
          'Internal REST API. See `docs/plans/2026-04-16-api-docs-design.md` for conventions.',
      },
      servers: [
        { url: 'http://localhost:3001', description: 'Local dev' },
        { url: 'https://staging-api.pazarsync.com', description: 'Staging' },
      ],
      security: [{ bearerAuth: [] }],
    });

    app.get(
      '/docs',
      Scalar({
        url: '/v1/openapi.json',
        pageTitle: 'PazarSync API Reference',
      }),
    );
  }

  // ─── Webhook routes (mounted BEFORE authMiddleware) ────────────────
  // Marketplace webhook callers are NOT Supabase-authenticated users; each
  // webhook route runs its own store-scoped verify middleware (Basic Auth
  // against Store.webhookSecret). Mounted in the public bracket so the
  // global JWT auth doesn't pre-empt the per-store auth.
  // Design: docs/plans/2026-05-20-trendyol-webhook-receiver-design.md §4.4
  app.route('/', trendyolWebhookRoutes);

  // ─── Auth boundary ─────────────────────────────────────────────────
  // Everything below here requires a valid Supabase Bearer token.
  app.use('*', authMiddleware);

  // ─── Global per-user rate limit (SECURITY.md §6 baseline) ──────────
  // Numbers live in `config/rate-limits.ts` — single source of truth so
  // deployment/runbook reviewers see every limit in one file. Per-route
  // limits (e.g. POST /stores) layer on top via the `middleware` option
  // on createRoute inside each sub-app.
  app.use('*', rateLimit(RATE_LIMITS.GLOBAL));

  // ─── Platform admin gate ───────────────────────────────────────────
  // Every /v1/admin route answers only to a platform admin on an AAL2 (TOTP)
  // session. The gate lives on this PARENT app, never inside the admin sub-app,
  // so no admin route can be registered around it. `/admin/*` also matches the
  // bare `/v1/admin` and `/v1/admin/`, and the gate runs once per request.
  // Pinned by tests/integration/routes/admin/admin-gate-coverage.test.ts.
  app.use('/admin/*', platformAdminMiddleware);
  app.route('/', adminRoutes);

  // ─── Authenticated routes ──────────────────────────────────────────
  app.route('/', meRoutes);
  app.route('/', organizationRoutes);
  app.route('/', memberRoutes);
  app.route('/', storeRoutes);
  app.route('/', orderRoutes);
  app.route('/', claimRoutes);
  app.route('/', livePerformanceRoutes);
  app.route('/', productRoutes);
  app.route('/', productsSubRoutes);
  app.route('/', productPricingRoutes);
  app.route('/', syncLogRoutes);
  app.route('/', costProfileRoutes);
  app.route('/', costProfileAttachmentRoutes);
  app.route('/', quickCostRoutes);
  app.route('/', variantRoutes);
  app.route('/', commissionRateRoutes);
  app.route('/', commissionTariffRoutes);
  app.route('/', plusCommissionTariffRoutes);
  app.route('/', advantageTariffRoutes);
  app.route('/', flashProductRoutes);
  app.route('/', discountListRoutes);
  app.route('/', marketplaceCampaignRoutes);
  app.route('/', shippingRoutes);
  app.route('/', profitSettingsRoutes);

  return app;
}
