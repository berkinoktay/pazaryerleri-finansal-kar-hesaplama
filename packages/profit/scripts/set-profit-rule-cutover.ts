// Release script: store the cutover of a profit rule, the Istanbul start of the
// business day from which the rule applies. Orders of earlier days keep the rule
// they were computed with; a rule without a row is not in force.
//
// Safety: the decision is the pure `cutoverWriteRefusal`, judged by the database
// clock (the clock the day close settles with). It accepts only the current Istanbul
// business day, and it refuses to move a cutover that already governs closed days,
// because that would change the rule of a closed day.
// `--after-rollback` allows the second one: only for a re-release after the code was
// rolled back, when those days were recomputed under the old rule. The script also
// refuses to run between 23:50 and 00:15 Istanbul, while the day close finalises the day.
//
// Writing the row recomputes nothing by itself. Right after `--apply`, run
// `scripts/enqueue-non-final-orders.ts --all --apply`: every order of a day at or
// after an accepted cutover is non-final, so that run recomputes exactly the orders
// the rule now governs. Do the same on any database that gets its row later (a reset
// or a new environment).
//
// Dry run by default: prints the rule, the stored cutover, the target and the
// refusal, and writes nothing. `--apply` upserts the row when there is no refusal.
// Any refusal writes nothing and exits 1. Only the rule and instants are printed,
// never a credential.
//
// Run from inside the package (connects with DATABASE_URL from the workspace-root .env),
// once per rule: `<ProfitRule>` is one member of the enum and every rule has its own row.
//   cd packages/profit && pnpm exec tsx --env-file=../../.env scripts/set-profit-rule-cutover.ts --rule <ProfitRule> --business-date YYYY-MM-DD
//   cd packages/profit && pnpm exec tsx --env-file=../../.env scripts/set-profit-rule-cutover.ts --rule <ProfitRule> --business-date YYYY-MM-DD --apply
// The `pnpm --filter @pazarsync/profit exec` form does not find the .env file.

import { prisma } from '@pazarsync/db';
import { ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRange, getBusinessDayRangeOfDate } from '@pazarsync/utils';

import {
  cutoverWriteRefusal,
  isInDayCloseWindow,
  type CutoverWriteRefusal,
} from '../src/core/seller-costs/purchase-cost-rule';
import { readDbNow } from '../src/persistence/db-clock';

const USAGE =
  'Usage: set-profit-rule-cutover.ts --rule <ProfitRule> --business-date YYYY-MM-DD [--after-rollback] [--apply]\n' +
  `Rules: ${Object.values(ProfitRule).join(', ')}`;

const APPLY_FLAG = '--apply';
const AFTER_ROLLBACK_FLAG = '--after-rollback';
const RULE_FLAG = '--rule';
const BUSINESS_DATE_FLAG = '--business-date';
// `--rule <value> --business-date <value>`: two flags with one value each.
const VALUE_ARG_COUNT = 4;

const PROFIT_RULES: readonly string[] = Object.values(ProfitRule);

/** One sentence per refusal of `cutoverWriteRefusal`. */
const REFUSAL_REASONS: Readonly<Record<CutoverWriteRefusal, string>> = {
  TARGET_NOT_TODAY:
    'the business date must be the current Istanbul business day: a closed day keeps its rule, and a later day would leave today under the old rule while the screens already follow the new one',
  CURRENT_GOVERNS_CLOSED_DAYS:
    'the stored cutover already governs closed days, and moving it would return them to the old rule; pass --after-rollback only when the code was rolled back and those days were recomputed',
};

const DAY_CLOSE_WINDOW_REASON =
  'the day close runs between 23:50 and 00:15 Istanbul; run again after 00:15 so no order is finalised halfway through the change';

interface ParsedArgs {
  readonly rule: ProfitRule;
  readonly businessDate: string;
  readonly apply: boolean;
  readonly afterRollback: boolean;
}

function isProfitRule(value: string): value is ProfitRule {
  return PROFIT_RULES.includes(value);
}

/** The value after `flag`, or null when the flag is absent or has no value. */
function flagValue(argv: readonly string[], flag: string): string | null {
  const index = argv.indexOf(flag);
  if (index === -1) return null;
  const value = argv[index + 1];
  return value !== undefined && !value.startsWith('--') ? value : null;
}

/** Parses the argv tail, or null when the arguments are invalid. */
function parseArgs(argv: readonly string[]): ParsedArgs | null {
  // pnpm forwards a literal `--` when the caller writes `pnpm exec tsx <script> -- <args>`.
  const args = argv.filter((arg) => arg !== '--');
  const apply = args.includes(APPLY_FLAG);
  const afterRollback = args.includes(AFTER_ROLLBACK_FLAG);
  const rest = args.filter((arg) => arg !== APPLY_FLAG && arg !== AFTER_ROLLBACK_FLAG);
  if (rest.length !== VALUE_ARG_COUNT) return null;
  const rule = flagValue(rest, RULE_FLAG);
  const businessDate = flagValue(rest, BUSINESS_DATE_FLAG);
  if (rule === null || businessDate === null || !isProfitRule(rule)) return null;
  return { rule, businessDate, apply, afterRollback };
}

/** The outcome of one run, decided and (with --apply) written inside one transaction. */
type RunOutcome =
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'dry-run' }
  | { readonly kind: 'stored'; readonly effectiveFrom: Date };

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === null) {
    console.error(USAGE);
    return 1;
  }
  // Throws on a value that is not YYYY-MM-DD naming a real calendar date.
  const target = getBusinessDayRangeOfDate(parsed.businessDate).start;

  const outcome = await prisma.$transaction(async (tx): Promise<RunOutcome> => {
    if (parsed.apply) {
      // Serialises two concurrent writers of the cutover, so each one judges the row
      // the other committed; readers of the table are never blocked by this mode.
      await tx.$executeRaw`LOCK TABLE profit_rule_cutovers IN SHARE ROW EXCLUSIVE MODE`;
    }
    const dbNow = await readDbNow(tx);
    const stored = await tx.profitRuleCutover.findUnique({
      where: { rule: parsed.rule },
      select: { effectiveFrom: true },
    });
    const current = stored?.effectiveFrom ?? null;
    const todayStart = getBusinessDayRange(dbNow).start;
    const refusal = cutoverWriteRefusal({
      target,
      current,
      todayStart,
      afterRollback: parsed.afterRollback,
    });
    const inDayCloseWindow = isInDayCloseWindow(dbNow);

    console.log(
      JSON.stringify({
        rule: parsed.rule,
        current: current?.toISOString() ?? null,
        target: target.toISOString(),
        refusal,
        databaseNow: dbNow.toISOString(),
        inDayCloseWindow,
      }),
    );

    if (inDayCloseWindow) return { kind: 'refused', reason: DAY_CLOSE_WINDOW_REASON };
    if (refusal !== null) return { kind: 'refused', reason: REFUSAL_REASONS[refusal] };
    if (!parsed.apply) return { kind: 'dry-run' };

    const written = await tx.profitRuleCutover.upsert({
      where: { rule: parsed.rule },
      create: { rule: parsed.rule, effectiveFrom: target },
      update: { effectiveFrom: target },
      select: { effectiveFrom: true },
    });
    return { kind: 'stored', effectiveFrom: written.effectiveFrom };
  });

  switch (outcome.kind) {
    case 'refused': {
      console.error(`Refused, nothing written: ${outcome.reason}.`);
      return 1;
    }
    case 'dry-run': {
      console.log(`Dry run: nothing written. Re-run with ${APPLY_FLAG} to store the cutover.`);
      return 0;
    }
    case 'stored': {
      console.log(
        `Stored: ${parsed.rule} applies from ${outcome.effectiveFrom.toISOString()}. Next: ` +
          'run scripts/enqueue-non-final-orders.ts --all --apply; writing the row recomputes nothing.',
      );
      return 0;
    }
    default: {
      const _exhaustive: never = outcome;
      throw new Error(`unhandled outcome ${JSON.stringify(_exhaustive)}`);
    }
  }
}

main()
  .then(async (exitCode) => {
    await prisma.$disconnect();
    process.exitCode = exitCode;
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await prisma.$disconnect();
    process.exitCode = 1;
  });
