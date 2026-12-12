import { createApiClient, type Middleware, type paths } from '@pazarsync/api-client';

import { networkError } from '@/lib/api-error';

/**
 * Event bus for auth-related signals the apiClient emits. A Client
 * Component subscriber (SessionExpiredHandler) reacts to these by
 * signing the user out, clearing caches, and redirecting to /login.
 *
 * Module scope EventTarget is safe — it's instantiated once per
 * execution context (browser / server), and only the browser has a
 * subscriber that fires UI side effects.
 */
export const authEvents = new EventTarget();

export const AUTH_SESSION_EXPIRED = 'session-expired';

/**
 * Factory for the typed API client. Callers provide a `getAccessToken`
 * that returns the current Supabase access token (or null for anon).
 * The middleware injects it as `Authorization: Bearer <jwt>` on every
 * outgoing request. A response middleware listens for 401 replies and
 * dispatches a session-expired event on the shared authEvents bus so
 * the UI can react globally. Only a 401 does that: a 503
 * AUTH_UNAVAILABLE must not start the sign-out flow.
 *
 * `getAccessToken` may reject with an `ApiError` (AUTH_UNAVAILABLE when
 * the session refresh failed for a retryable reason). The rejection
 * propagates out of the client call (`apiClient.GET(...)` rejects with
 * the same `ApiError` instance) and no request is sent.
 *
 * A request that cannot be sent or answered at all (fetch rejects: API
 * down, DNS, CORS, connection reset) rejects with a NETWORK_ERROR
 * `ApiError` (status 0), so the global toast can name it. A request the
 * caller aborted keeps its abort error: React Query owns cancellation.
 *
 * Two pre-built instances exist:
 *   - `@/lib/api-client/browser` → Client Components (browser Supabase)
 *   - `@/lib/api-client/server`  → Server Components / Actions / Route
 *                                   Handlers (server Supabase, cookie
 *                                   store per request → factory function)
 *
 * The two instances share this factory so request shape, error handling,
 * and typing stay identical across execution contexts.
 */
export interface ApiClientOptions {
  getAccessToken: () => Promise<string | null>;
}

export function makeApiClient({ getAccessToken }: ApiClientOptions) {
  const baseUrl = process.env['NEXT_PUBLIC_API_URL'] ?? 'http://localhost:3001';
  const client = createApiClient<paths>({ baseUrl });

  const authMiddleware: Middleware = {
    async onRequest({ request }) {
      const token = await getAccessToken();
      if (token !== null) {
        request.headers.set('Authorization', `Bearer ${token}`);
      }
      return request;
    },
    onResponse({ response }) {
      if (response.status === 401) {
        authEvents.dispatchEvent(new Event(AUTH_SESSION_EXPIRED));
      }
      return undefined;
    },
    // Called only when fetch itself rejects; an onRequest throw (the token
    // getter's AUTH_UNAVAILABLE) never reaches here.
    onError({ request, error }) {
      if (request.signal.aborted) return undefined;
      return networkError(error);
    },
  };
  client.use(authMiddleware);

  return client;
}
