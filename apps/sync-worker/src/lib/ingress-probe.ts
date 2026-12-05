// Reachability probe of the worker's own public ingress.
//
// Trendyol delivers webhooks to `${PUBLIC_API_BASE_URL}/v1/webhooks/orders/...`.
// When that URL is down (a closed ngrok tunnel, a broken ingress), every
// delivery fails and Trendyol e-mails the seller. The webhook reconcile tick
// calls this probe before registering a new subscription and holds the
// register back while it fails (see the INGRESS GATE in
// handlers/webhook-reconcile.ts).

import { syncLog } from '@pazarsync/sync-core';

/**
 * The API's public health route: `healthRoute` in apps/api/src/app.ts, mounted
 * under the `/v1` base path, no auth. It answers 200 `{ "status": "ok" }`.
 */
export const INGRESS_PROBE_PATH = '/v1/health';

export const INGRESS_PROBE_TIMEOUT_MS = 5_000;

/**
 * Why a probe failed:
 *   - 'http-status': any status other than 200, a redirect included (`httpStatus`
 *     carries it);
 *   - 'body': a 200 whose body is not JSON or not `{ status: 'ok' }` (e.g. a
 *     tunnel provider's HTML page);
 *   - 'network': fetch failed (DNS, refused connection, TLS);
 *   - 'timeout': no complete answer within `INGRESS_PROBE_TIMEOUT_MS`.
 */
export type IngressProbeFailureReason = 'http-status' | 'body' | 'network' | 'timeout';

export type IngressProbeResult =
  | { ok: true }
  | { ok: false; reason: IngressProbeFailureReason; httpStatus?: number };

function isHealthyBody(body: unknown): boolean {
  return typeof body === 'object' && body !== null && 'status' in body && body.status === 'ok';
}

/** The error `AbortSignal.timeout` (or any abort) rejects fetch and body reads with. */
function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
}

/**
 * GET `${baseUrl}/v1/health` and report whether our own API answered it.
 *
 * Passes only for a 200 whose JSON body is an object with `status: 'ok'`;
 * every other outcome is a failure with its reason (see
 * `IngressProbeFailureReason`). Redirects are not followed: an ingress that
 * redirects the health route would redirect Trendyol's deliveries too. Never
 * throws: a failed probe is the answer, not an error. `baseUrl` is expected
 * without a trailing slash.
 */
export async function probeIngress(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<IngressProbeResult> {
  let res: Response;
  try {
    res = await fetchImpl(`${baseUrl}${INGRESS_PROBE_PATH}`, {
      method: 'GET',
      // ngrok's free tier may answer with an HTML interstitial instead of
      // forwarding; this header skips it.
      headers: { 'ngrok-skip-browser-warning': '1' },
      redirect: 'manual',
      signal: AbortSignal.timeout(INGRESS_PROBE_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, reason: isTimeoutError(err) ? 'timeout' : 'network' };
  }

  if (res.status !== 200) {
    // Free the connection. The status alone is the answer, so a failed cancel
    // does not change the result; it is logged and never thrown.
    try {
      await res.body?.cancel();
    } catch (err) {
      syncLog.info('webhook.ingress-probe-body-cancel-failed', {
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
    return { ok: false, reason: 'http-status', httpStatus: res.status };
  }

  let body: unknown;
  try {
    body = await res.json();
  } catch (err) {
    // The timeout can fire while the body is still arriving; anything else
    // here means the body is not JSON.
    return { ok: false, reason: isTimeoutError(err) ? 'timeout' : 'body' };
  }
  return isHealthyBody(body) ? { ok: true } : { ok: false, reason: 'body' };
}
