/**
 * The platform admin gate for `/v1/admin/*`.
 *
 * Runs after `authMiddleware` (which verified the token and set `userId`) and lets
 * a request through only when BOTH hold:
 *   1. `userId` has a `platform_admins` row (read on every request, so a revoke
 *      takes effect on the next request), else 403 PLATFORM_ADMIN_REQUIRED;
 *   2. GoTrue reports the same Bearer token as an AAL2 session whose `amr` lists a
 *      `totp` method, else 403 MFA_REQUIRED (401 when GoTrue rejects the token,
 *      503 when GoTrue cannot answer).
 *
 * The admin check runs first on purpose: a non-admin learns nothing about MFA
 * state and costs no GoTrue round trip. The assurance check verifies the token
 * itself (`readVerifiedAssurance`), so the gate does not depend on what ran
 * before it to trust the level.
 *
 * Mount it on the PARENT app (`app.use(...)` in createApp), not inside a sub-app:
 * see the Variables trap documented in `src/lib/ensure-org-member.ts`. Admin
 * handlers call `requirePlatformAdminContext(c)` first, so a route mounted
 * outside the gate fails closed.
 */

import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';

import { REQUEST_ID_HEADER } from '../lib/constants';
import { AdminAccessError, UnauthorizedError } from '../lib/errors';
import { readVerifiedAssurance } from '../lib/session-assurance';
import { isPlatformAdmin } from '../services/platform-admin.service';
import { readBearerToken } from './auth.middleware';

/** What the gate records for the handler once every check passed. */
export interface PlatformAdminContext {
  readonly userId: string;
}

/**
 * `platformAdmin` is optional on purpose: it exists only after the gate ran.
 * Handlers read it through `requirePlatformAdminContext`, never with `c.get`.
 */
export type PlatformAdminVariables = {
  userId: string;
  platformAdmin?: PlatformAdminContext;
};

/** The `amr` method GoTrue records for a TOTP verification. */
const TOTP_AMR_METHOD = 'totp';

export const platformAdminMiddleware = createMiddleware<{ Variables: PlatformAdminVariables }>(
  async (c, next) => {
    // Typed as unknown: when the gate is mounted before authMiddleware the key is
    // absent at runtime even though the Variables type says string.
    const userId: unknown = c.get('userId');
    if (typeof userId !== 'string' || userId.length === 0) {
      throw new Error('platformAdminMiddleware ran without userId; mount it after authMiddleware');
    }

    if (!(await isPlatformAdmin(userId))) {
      throw new AdminAccessError('PLATFORM_ADMIN_REQUIRED');
    }

    const assurance = await readVerifiedAssurance(
      readBearerToken(c),
      () => c.res.headers.get(REQUEST_ID_HEADER) ?? undefined,
    );
    if (!assurance.verified) {
      throw new UnauthorizedError('Invalid or expired token');
    }
    if (assurance.level !== 'aal2' || !assurance.methods.includes(TOTP_AMR_METHOD)) {
      throw new AdminAccessError('MFA_REQUIRED');
    }

    c.set('platformAdmin', { userId });
    await next();
  },
);

/**
 * Handler-side counterpart of `platformAdminMiddleware` (defence in depth). Returns
 * what the gate recorded; throws a plain Error (500, not 403) when the gate did
 * not run, because a route outside the gate is a wiring bug.
 */
export function requirePlatformAdminContext(
  c: Context<{ Variables: PlatformAdminVariables }>,
): PlatformAdminContext {
  const admin = c.get('platformAdmin');
  if (admin === undefined) {
    throw new Error('Platform admin gate did not run for this request');
  }
  return admin;
}
