import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { ForbiddenError } from '@/lib/errors';
import {
  requirePlatformAdminContext,
  type PlatformAdminContext,
  type PlatformAdminVariables,
} from '@/middleware/platform-admin.middleware';

const ADMIN_USER_ID = 'aaaaaaaa-1111-4111-8111-11111111111a';

/**
 * Runs `requirePlatformAdminContext` inside a real Hono request so it reads a
 * real context; `admin` is what the gate would have recorded. Returns the
 * helper's result, or the error it threw.
 */
async function runGuard(admin: PlatformAdminContext | undefined): Promise<unknown> {
  let outcome: unknown;
  const app = new Hono<{ Variables: PlatformAdminVariables }>();
  app.get('/', (c) => {
    if (admin !== undefined) c.set('platformAdmin', admin);
    try {
      outcome = requirePlatformAdminContext(c);
    } catch (err) {
      outcome = err;
    }
    return c.body(null, 204);
  });
  await app.request('/');
  return outcome;
}

describe('requirePlatformAdminContext', () => {
  it('throws when the flag is missing', async () => {
    const outcome = await runGuard(undefined);

    expect(outcome).toBeInstanceOf(Error);
    // A plain Error (500), never a 403: a route outside the gate is a wiring bug.
    expect(outcome).not.toBeInstanceOf(ForbiddenError);
  });

  it('returns the context when present', async () => {
    const admin: PlatformAdminContext = { userId: ADMIN_USER_ID };

    const outcome = await runGuard(admin);

    expect(outcome).toEqual(admin);
  });
});
