import { ApiError } from '@/lib/api-error';

/** The lowest status of a request the API refused (a 4xx). */
const CLIENT_ERROR_MIN_STATUS = 400;
/** The lowest status of a failure on the API's side (a 5xx). */
const SERVER_ERROR_MIN_STATUS = 500;
/** Too many requests: the same request may go through once the limit resets. */
const RATE_LIMITED_STATUS = 429;

/**
 * True when the API refused a cost write in a way that sending the same request again cannot
 * change: a 4xx other than 429 (a field it refused, a type change it does not allow, a profile
 * that is gone). False for a 429, a 5xx (a busy write included) and a request that got no
 * answer at all (status 0), which a retry may get through, and for any error that is not an
 * `ApiError`.
 */
export function isFinalCostWriteRefusal(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status >= CLIENT_ERROR_MIN_STATUS &&
    error.status < SERVER_ERROR_MIN_STATUS &&
    error.status !== RATE_LIMITED_STATUS
  );
}
