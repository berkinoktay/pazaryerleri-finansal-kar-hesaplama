/**
 * Frontend mirror of the backend's RFC 7807 ProblemDetails. Imported by
 * every api function — a single place that knows how to turn an
 * openapi-fetch `{ error, response }` pair into a typed throw.
 *
 * Consumers should rely on `.code` for branching / i18n, `.status` for
 * HTTP-level decisions (e.g. retry), and `.problem.errors` for
 * field-level validation details.
 */
export interface ProblemDetailsMeta {
  /**
   * Server-side correlation id. Echoed in the `X-Request-Id` response
   * header by `requestIdMiddleware` and stamped into the error body
   * by `app.onError`. Surface this in `ErrorFallback` so support
   * tickets can quote it.
   */
  requestId: string;
}

/**
 * Code of the `413` the API answers when an upload body exceeds its size limit, and of the
 * workbook engine's size refusal on `file`. Silent in the global toast pipeline: the upload
 * dialogs show it inline.
 */
export const PAYLOAD_TOO_LARGE = 'PAYLOAD_TOO_LARGE';

/**
 * Code of the `503` the API answers when Supabase Auth cannot verify the session, and of the
 * error the access-token getters throw (no request sent) when the session refresh failed for a
 * retryable reason. Toasted once with a fixed toast id; it never starts the sign-out flow.
 */
export const AUTH_UNAVAILABLE = 'AUTH_UNAVAILABLE';

const AUTH_UNAVAILABLE_STATUS = 503;
const AUTH_UNAVAILABLE_TYPE = 'https://api.pazarsync.com/errors/auth-unavailable';

/**
 * Code of the error a client call rejects with when the request cannot be sent or answered at all
 * (fetch rejects: API down, DNS, CORS, connection reset). Status 0, no response. Toasted once with
 * a fixed toast id while the browser is online; silent while offline (the network banner owns it).
 */
export const NETWORK_ERROR = 'NETWORK_ERROR';

const NETWORK_ERROR_STATUS = 0;
const NETWORK_ERROR_TYPE = 'https://api.pazarsync.com/errors/network';
const NETWORK_ERROR_DETAIL = 'Network request failed';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  errors?: Array<{ field: string; code: string; meta?: Record<string, unknown> }>;
  meta?: ProblemDetailsMeta;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: string;
  readonly problem: ProblemDetails;
  readonly requestId: string | undefined;
  /**
   * Seconds to wait before retrying, lifted from the `Retry-After`
   * response header on a 429 RATE_LIMITED. `undefined` for any response
   * that carried no such header. Consumed by the SyncCenter manual-trigger
   * cooldown countdown.
   */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    status: number,
    code: string,
    detail: string,
    problem: ProblemDetails,
    retryAfterSeconds?: number,
    options?: ErrorOptions,
  ) {
    super(`[${status.toString()} ${code}] ${detail}`, options);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
    this.problem = problem;
    this.requestId = problem.meta?.requestId;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * A key of an error's problem `meta` that `ProblemDetailsMeta` does not name (a code-specific
 * key riding next to `requestId`), read as unknown so the caller narrows it with a type guard.
 * `undefined` when the problem carries no `meta` or no such key.
 */
export function problemMetaValue(error: ApiError, key: string): unknown {
  const meta = error.problem.meta;
  if (meta === undefined) return undefined;
  return Object.getOwnPropertyDescriptor(meta, key)?.value;
}

function isProblemDetails(value: unknown): value is ProblemDetails {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['type'] === 'string' &&
    typeof v['title'] === 'string' &&
    typeof v['status'] === 'number' &&
    typeof v['code'] === 'string' &&
    typeof v['detail'] === 'string'
  );
}

/**
 * Convert an openapi-fetch error body into a thrown `ApiError`. Covers:
 *   - Backend ProblemDetails → full fidelity (`code`, `detail`, `errors`).
 *   - Non-ProblemDetails body (e.g., upstream 502 HTML) → UNKNOWN_ERROR
 *     with the HTTP status preserved.
 *   - `undefined` body + `undefined` response → NETWORK_ERROR (status 0).
 *
 * Always throws — call at the top of any api function after destructuring
 * openapi-fetch's `{ error, response }`.
 */
export function throwApiError(error: unknown, response: Response | undefined): never {
  const retryAfterSeconds = parseRetryAfterSeconds(response);

  if (isProblemDetails(error)) {
    throw new ApiError(error.status, error.code, error.detail, error, retryAfterSeconds);
  }

  if (response === undefined) {
    throw networkError();
  }

  // Non-ProblemDetails error body (e.g. upstream 502 HTML, proxy gateway
  // response). Still try to capture the X-Request-Id header so support
  // can correlate against server logs — the header may have been stamped
  // by our middleware OR by an intermediate proxy.
  const headerRequestId = response.headers.get('X-Request-Id') ?? undefined;
  throw new ApiError(
    response.status,
    'UNKNOWN_ERROR',
    `Unexpected response ${response.status.toString()}`,
    {
      type: 'https://api.pazarsync.com/errors/unknown',
      title: 'Unknown error',
      status: response.status,
      code: 'UNKNOWN_ERROR',
      detail: `Unexpected response ${response.status.toString()}`,
      ...(headerRequestId !== undefined ? { meta: { requestId: headerRequestId } } : {}),
    },
    retryAfterSeconds,
  );
}

/**
 * The `ApiError` the access-token getters throw when the session refresh failed for a retryable
 * reason. Same shape as the API's 503 `AUTH_UNAVAILABLE`, built on the client because no request
 * is sent; it carries no request id and no `Retry-After`.
 */
export function authUnavailableError(): ApiError {
  return new ApiError(
    AUTH_UNAVAILABLE_STATUS,
    AUTH_UNAVAILABLE,
    'The session could not be verified',
    {
      type: AUTH_UNAVAILABLE_TYPE,
      title: 'Authentication service unavailable',
      status: AUTH_UNAVAILABLE_STATUS,
      code: AUTH_UNAVAILABLE,
      detail: 'The session could not be verified',
    },
  );
}

/**
 * The `ApiError` a client call rejects with when the request cannot be sent or answered at all.
 * Built on the client because no response exists; it carries no request id and no `Retry-After`.
 * `cause` keeps the rejected fetch error (on the server its own `cause` names ECONNREFUSED,
 * ENOTFOUND or a TLS failure), so logs still tell those apart.
 */
export function networkError(cause?: unknown): ApiError {
  return new ApiError(
    NETWORK_ERROR_STATUS,
    NETWORK_ERROR,
    NETWORK_ERROR_DETAIL,
    {
      type: NETWORK_ERROR_TYPE,
      title: 'Network error',
      status: NETWORK_ERROR_STATUS,
      code: NETWORK_ERROR,
      detail: NETWORK_ERROR_DETAIL,
    },
    undefined,
    cause === undefined ? undefined : { cause },
  );
}

/**
 * Parse the `Retry-After` response header into whole seconds. The backend
 * always emits the delta-seconds form (`RateLimitedError` → `Retry-After:
 * <n>`), so only the integer case is handled; an HTTP-date value or a
 * missing / non-numeric header yields `undefined`.
 */
function parseRetryAfterSeconds(response: Response | undefined): number | undefined {
  if (response === undefined) return undefined;
  const raw = response.headers.get('Retry-After');
  if (raw === null) return undefined;
  const seconds = Number.parseInt(raw, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}
