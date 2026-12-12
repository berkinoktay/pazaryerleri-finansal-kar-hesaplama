import type { components } from '@pazarsync/api-client';
import { redirect } from 'next/navigation';

import { resolveActiveOrgId } from '@/lib/active-org';
import { resolveActiveStoreId } from '@/lib/active-store';
import { getServerApiClient } from '@/lib/api-client/server';
import { throwApiError } from '@/lib/api-error';

export type DashboardOrganization = components['schemas']['Organization'];
export type DashboardStore = components['schemas']['Store'];

/** What the dashboard shell needs to paint the sidebar on the first byte. */
export interface DashboardScope {
  orgs: DashboardOrganization[];
  activeOrg: DashboardOrganization;
  stores: DashboardStore[];
  activeStore: DashboardStore | null;
  activeStoreId: string | undefined;
}

const ONBOARDING_PATH = '/onboarding/create-organization';

/**
 * Loads the organizations, the active organization and its stores for the
 * dashboard layout, once per request.
 *
 * A failed request is an error, never "no organizations" or "no stores", and
 * never a redirect:
 *   - An error response throws an `ApiError` through `throwApiError`: the
 *     problem's `code` for a ProblemDetails body, `UNKNOWN_ERROR` with the
 *     HTTP status for any other body, an empty one included (for an empty
 *     body openapi-fetch can return neither `error` nor `data`, hence the
 *     `data === undefined` check).
 *   - A network failure rejects with a `NETWORK_ERROR` `ApiError` (status 0),
 *     built by the client's `onError` middleware, the fetch error as its `cause`.
 *   - The server token getter rejects with an `AUTH_UNAVAILABLE` `ApiError`,
 *     without sending a request, when the session refresh fails for a
 *     retryable reason.
 * A 401 throws too and does not redirect to `/login`: the proxy already sends
 * anonymous visitors there, so a 401 here means the API rejected a session the
 * proxy accepted, and a redirect could loop through the guest-only rule.
 *
 * The only redirect is to onboarding, and only after the organizations request
 * succeeded with an empty list (a registered user must belong to an
 * organization to use the panel).
 */
export async function loadDashboardScope(): Promise<DashboardScope> {
  const api = await getServerApiClient();

  const orgsResult = await api.GET('/v1/organizations', {});
  if (orgsResult.error !== undefined || orgsResult.data === undefined) {
    throwApiError(orgsResult.error, orgsResult.response);
  }
  const orgs = orgsResult.data.data;

  if (orgs.length === 0) {
    redirect(ONBOARDING_PATH);
  }

  const activeOrgId = await resolveActiveOrgId(orgs);
  const activeOrg = orgs.find((o) => o.id === activeOrgId);
  if (activeOrg === undefined) {
    // Unreachable in practice: orgs is non-empty and resolveActiveOrgId returns
    // a member org's id. Guards the type and the stale-cookie edge.
    redirect(ONBOARDING_PATH);
  }

  const storesResult = await api.GET('/v1/organizations/{orgId}/stores', {
    params: { path: { orgId: activeOrg.id } },
  });
  if (storesResult.error !== undefined || storesResult.data === undefined) {
    throwApiError(storesResult.error, storesResult.response);
  }
  const stores = storesResult.data.data;

  const activeStoreId = await resolveActiveStoreId(stores);
  const activeStore = stores.find((s) => s.id === activeStoreId) ?? null;

  return { orgs, activeOrg, stores, activeStore, activeStoreId };
}
