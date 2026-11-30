import { createRoute } from '@hono/zod-openapi';

import { createSubApp } from '../../lib/create-hono-app';
import { AdminAccessError } from '../../lib/errors';
import {
  requirePlatformAdminContext,
  type PlatformAdminVariables,
} from '../../middleware/platform-admin.middleware';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import {
  findPlatformAdminGrant,
  type PlatformAdminGrant,
} from '../../services/platform-admin.service';
import { AdminMeResponseSchema, type AdminMeResponse } from '../../validators/admin.validator';

const app = createSubApp<{ Variables: PlatformAdminVariables }>();

const getAdminMeRoute = createRoute({
  method: 'get',
  path: '/admin/me',
  tags: ['Admin'],
  summary: 'Get the calling platform admin',
  description:
    'Returns the calling platform administrator: their user id and when the platform admin ' +
    'capability was granted. Answers only when all three hold: a valid Bearer token, a ' +
    'platform admin grant for that user (read on every request, so a revoke applies at once), ' +
    'and a session verified with an authenticator code (AAL2 with a TOTP method). Read-only; ' +
    'takes no organization and reads no tenant data.',
  security: [{ bearerAuth: [] }],
  responses: {
    200: {
      content: { 'application/json': { schema: AdminMeResponseSchema } },
      description: 'The calling platform admin',
      headers: RateLimitHeaders,
    },
    401: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Missing, invalid or expired auth token',
    },
    403: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'PLATFORM_ADMIN_REQUIRED when the user is not a platform admin; MFA_REQUIRED when the ' +
        'admin session is not verified with an authenticator code (not AAL2 with TOTP)',
    },
    429: Common429Response,
  },
});

function toAdminMeResponse(grant: PlatformAdminGrant): AdminMeResponse {
  return {
    userId: grant.userId,
    grantedAt: grant.createdAt.toISOString(),
    assuranceLevel: 'aal2',
  };
}

app.openapi(getAdminMeRoute, async (c) => {
  const admin = requirePlatformAdminContext(c);
  const grant = await findPlatformAdminGrant(admin.userId);
  // Revoked between the gate and this read: refuse exactly as the gate would.
  if (grant === null) {
    throw new AdminAccessError('PLATFORM_ADMIN_REQUIRED');
  }
  return c.json(toAdminMeResponse(grant), 200);
});

export default app;
