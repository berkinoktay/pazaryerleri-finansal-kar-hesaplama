/**
 * SHARED cost profiles: the named profiles a seller lists, opens by id and attaches
 * (cost entry redesign, slice 1, plan D9). A LISTING_OWN profile (the hidden profile
 * behind a variant's quick amount) has no name and is never addressed through these
 * routes, so a SHARED-only reader may rely on the name being set.
 */

import type { Prisma } from '@pazarsync/db';
import { CostProfileScope } from '@pazarsync/db/enums';

/**
 * The filter of every reader that lists a profile or addresses one by id: profile
 * listings, the by-id routes, attach/detach/replace and the today-impact preview. An
 * own (LISTING_OWN) profile id is answered exactly like a missing one (404), so its
 * existence never leaks. Readers of a variant's costed status and cost totals (the
 * missing-cost predicates, the cost aggregates, the profit engine) count every scope,
 * and only the purchase role decides the status; they must never take this filter: the
 * two predicates are never merged.
 */
export const SHARED_COST_PROFILE_WHERE = {
  scope: CostProfileScope.SHARED,
} as const satisfies Prisma.CostProfileWhereInput;

/**
 * The name of a profile read through a SHARED-only path, for the wire. A null name is
 * an invariant breach (`cost_profiles_scope_shape_check` forbids a nameless SHARED
 * profile), so it throws a plain `Error` naming the profile id: the request ends as a
 * 500, never as a profile with an invented name.
 */
export function requireSharedProfileName(row: { id: string; name: string | null }): string {
  if (row.name === null) {
    throw new Error(`Cost profile ${row.id} has no name on a shared-profile path`);
  }
  return row.name;
}
