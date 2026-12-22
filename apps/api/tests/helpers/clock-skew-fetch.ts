/** PostgREST's code for a rejected JWT claim; the message tells which claim. */
const JWT_CLAIMS_ERROR_CODE = 'PGRST303';
const ISSUED_IN_FUTURE_MESSAGE = 'JWT issued at future';

const RETRY_DELAY_MS = 500;
const MAX_RETRIES = 10;

async function isIssuedInFuture(response: Response): Promise<boolean> {
  if (response.status !== 401) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof body === 'object' &&
    body !== null &&
    'code' in body &&
    body.code === JWT_CLAIMS_ERROR_CODE &&
    'message' in body &&
    body.message === ISSUED_IN_FUTURE_MESSAGE
  );
}

/**
 * A `fetch` for the RLS test clients that waits out container clock skew.
 *
 * The auth container stamps a fresh token's `iat`. When the PostgREST container's
 * clock is slightly behind, it rejects that token until its own clock catches up.
 * Only that exact rejection is retried: the request never reached the database, so
 * a retry cannot hide a policy result. If the skew outlasts the retries, the
 * rejection is returned and the test fails as before.
 */
export function createClockSkewFetch(
  baseFetch: typeof fetch = fetch,
  retryDelayMs: number = RETRY_DELAY_MS,
): typeof fetch {
  return async (input, init) => {
    let response = await baseFetch(input, init);
    for (let retry = 0; retry < MAX_RETRIES && (await isIssuedInFuture(response)); retry += 1) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      response = await baseFetch(input, init);
    }
    return response;
  };
}
