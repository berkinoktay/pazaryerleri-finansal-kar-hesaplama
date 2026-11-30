/**
 * The `/v1/admin` surface: platform routes, no organization, no tenant data.
 *
 * Every route here is gated by `platformAdminMiddleware`, which createApp() mounts
 * on the PARENT app for `/admin/*`, never inside this sub-app (see the Variables
 * trap documented in src/lib/ensure-org-member.ts). Each handler still calls
 * `requirePlatformAdminContext(c)` first, so a route that runs outside the gate
 * fails closed. tests/integration/routes/admin/admin-gate-coverage.test.ts
 * enumerates every route registered here and proves the gate refuses a non-admin.
 */

import { createSubApp } from '../../lib/create-hono-app';
import type { PlatformAdminVariables } from '../../middleware/platform-admin.middleware';

import getAdminMe from './me.route';

const app = createSubApp<{ Variables: PlatformAdminVariables }>();

app.route('/', getAdminMe);

export default app;
