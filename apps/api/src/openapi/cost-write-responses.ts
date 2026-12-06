import { z } from '@hono/zod-openapi';

import { ProblemDetailsSchema } from './error-schemas';

/**
 * The 503 every seller cost write route can answer (`runStoreCostWrite`): the store cost
 * lock stayed held past its bound, Postgres broke a deadlock, the transaction or pool
 * timed out, or the write straddled a business-day end twice. Retryable; set as a route's
 * `responses[503]`.
 */
export const CostWrite503Response = {
  description:
    'Costs of the store are being written by another request, or the server is too busy to write them now (COST_WRITE_BUSY)',
  headers: z.object({
    'Retry-After': z.number().int().openapi({ description: 'Seconds to wait before retrying' }),
  }),
  content: {
    'application/json': { schema: ProblemDetailsSchema },
  },
};
