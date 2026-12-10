/**
 * Authentication limits. Single source of truth for the numbers the auth path sends
 * to clients, so the policy reads in one place instead of as magic numbers inside
 * middleware. Every value here is API-only.
 */

/**
 * `Retry-After` value (seconds) sent with 503 AUTH_UNAVAILABLE, when Supabase Auth
 * (GoTrue) could not answer the session check. Five seconds covers a short gateway
 * or network blip and matches the client copy, which asks the user to retry in a few
 * seconds. A longer value would only delay the common case.
 */
export const AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS = 5;
