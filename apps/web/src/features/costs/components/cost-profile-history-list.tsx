'use client';

import { formatCurrency } from '@pazarsync/utils';
import {
  Archive01Icon,
  ArrowReloadVerticalIcon,
  ArrowRight02Icon,
  Clock01Icon,
  Edit01Icon,
  PlusSignSquareIcon,
  UserIcon,
} from 'hugeicons-react';
import { useFormatter, useTranslations } from 'next-intl';
import * as React from 'react';

import { EmptyState } from '@/components/patterns/empty-state';
import { TimeAgo } from '@/components/patterns/time-ago';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';

import {
  isCostChargeBasis,
  isCostProfileType,
  isPurchaseProfile,
  type CostChargeBasis,
  type CostProfileType,
  type CostProfileVersion,
} from '../types/cost-profile.types';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CostProfileHistoryListProps {
  versions: CostProfileVersion[];
  isLoading: boolean;
}

// Versioned fields we can render in a diff: the backend's TRACKED list in
// cost-profile.service.ts plus `type`. A profile's role is now fixed at creation,
// so no new version changes it, but rows written before that still carry `type`
// in their changed fields.
const DIFF_FIELDS = [
  'name',
  'type',
  'chargeBasis',
  'amountGross',
  'vatRate',
  'note',
  'archivedAt',
] as const;

type DiffField = (typeof DIFF_FIELDS)[number];

const DIFF_FIELD_SET: ReadonlySet<string> = new Set(DIFF_FIELDS);

// Maps each diff field to its message key under the `costs.detail.history`
// namespace, so every rendered label flows through next-intl.
const FIELD_LABEL_KEY = {
  name: 'fields.name',
  type: 'fields.type',
  chargeBasis: 'fields.chargeBasis',
  amountGross: 'fields.amountGross',
  vatRate: 'fields.vatRate',
  note: 'fields.note',
  archivedAt: 'fields.archivedAt',
} as const satisfies Record<DiffField, string>;

function isDiffField(key: string): key is DiffField {
  return DIFF_FIELD_SET.has(key);
}

/**
 * The fields the "created" entry lists. A product cost is always charged per unit, so its basis
 * is no choice the seller made and is left out.
 */
function initialFieldsOf(version: CostProfileVersion): DiffField[] {
  return DIFF_FIELDS.filter(
    (field) => field !== 'archivedAt' && (field !== 'chargeBasis' || !isPurchaseProfile(version)),
  );
}

/** The locale-bound pieces a rendered value needs. */
interface ValueFormatters {
  /** The display name of a role, from the `costs.types` messages. */
  roleLabel: (type: CostProfileType) => string;
  /** How an extra expense is charged, from the `costs.chargeBasis` messages. */
  basisLabel: (basis: CostChargeBasis) => string;
  /** An ISO instant through a registered next-intl date preset. */
  dateTime: (iso: string) => string;
  /** Stands in for the name of a version written while the profile was a quick amount. */
  quickAmountLabel: string;
}

type HistoryTranslator = ReturnType<typeof useTranslations<'costs.detail.history'>>;

// How each field reads in the timeline; null renders as a dash. The role and the charge basis
// read as their names ("product cost", "once per order"), never the enum literal, and a stored
// value that is no longer one of them falls back to the raw text. Amount and VAT read as they
// do everywhere else. Display formatting only: no amount is computed here.
const FIELD_FORMATTERS = {
  name: (version, fmt) => version.name ?? fmt.quickAmountLabel,
  type: (version, fmt) =>
    isCostProfileType(version.type) ? fmt.roleLabel(version.type) : String(version.type),
  chargeBasis: (version, fmt) =>
    isCostChargeBasis(version.chargeBasis)
      ? fmt.basisLabel(version.chargeBasis)
      : String(version.chargeBasis),
  amountGross: (version) => formatCurrency(version.amountGross),
  vatRate: (version) => `%${version.vatRate}`,
  note: (version) => version.note,
  archivedAt: (version, fmt) =>
    version.archivedAt !== null ? fmt.dateTime(version.archivedAt) : null,
} satisfies Record<DiffField, (version: CostProfileVersion, fmt: ValueFormatters) => string | null>;

function formatValue(version: CostProfileVersion, field: DiffField, fmt: ValueFormatters): string {
  return FIELD_FORMATTERS[field](version, fmt) ?? '—';
}

// Who made the change, never as a raw user id. The API decides what this reader may know.
const CHANGER_KEYS = {
  SYSTEM: 'system',
  SELF: 'changedBySelf',
  MEMBER: 'changedByTeamMember',
  FORMER_MEMBER: 'changedByFormerMember',
  UNDISCLOSED: 'changedByTeamMember',
} as const satisfies Record<CostProfileVersion['changedByKind'], string>;

function changedByLabel(version: CostProfileVersion, t: HistoryTranslator): string {
  if (version.changedByName !== null) return t('changedBy', { name: version.changedByName });
  return t(CHANGER_KEYS[version.changedByKind]);
}

// ─── Event classification ────────────────────────────────────────────────────
// Each version is one of five event types — chosen so the seller reads
// "what happened" instead of "which version number". Order matters:
//   1. version 1                       → CREATED (initial create)
//   2. scope changed                   → CONVERTED (a quick amount became a named profile)
//   3. only archivedAt changed, → ts   → ARCHIVED
//   4. only archivedAt changed, → null → RESTORED
//   5. anything else                   → UPDATED

type HistoryEvent = 'created' | 'converted' | 'archived' | 'restored' | 'updated';

function classifyEvent(version: CostProfileVersion): HistoryEvent {
  if (version.version === 1) return 'created';
  const fields = version.changedFields;
  if (fields.includes('scope')) return 'converted';
  if (fields.length === 1 && fields[0] === 'archivedAt') {
    return version.archivedAt !== null ? 'archived' : 'restored';
  }
  return 'updated';
}

const EVENT_ICON: Record<HistoryEvent, React.ComponentType<{ className?: string }>> = {
  created: PlusSignSquareIcon,
  converted: ArrowRight02Icon,
  updated: Edit01Icon,
  archived: Archive01Icon,
  restored: ArrowReloadVerticalIcon,
};

const EVENT_DOT_CLASS: Record<HistoryEvent, string> = {
  created: 'bg-success text-success-foreground',
  converted: 'bg-info text-info-foreground',
  updated: 'bg-primary text-primary-foreground',
  archived: 'bg-warning text-warning-foreground',
  restored: 'bg-info text-info-foreground',
};

// ─── Skeleton ────────────────────────────────────────────────────────────────

function HistorySkeleton(): React.ReactElement {
  const tCommon = useTranslations('common');
  return (
    <div className="gap-md flex flex-col" role="status" aria-busy aria-label={tCommon('loading')}>
      {[0, 1, 2].map((i) => (
        <div key={i} className="gap-sm flex items-start">
          <Skeleton className="mt-1 size-7 rounded-full" />
          <div className="gap-xs flex flex-1 flex-col">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-3 w-48" />
            <Skeleton className="h-3 w-64" />
          </div>
        </div>
      ))}
    </div>
  );
}

// ─── Diff rows (the visual core of this redesign) ─────────────────────────────

interface InitialFieldProps {
  label: string;
  value: string;
}

function InitialFieldRow({ label, value }: InitialFieldProps): React.ReactElement {
  return (
    <div className="gap-sm flex items-baseline">
      <span className="text-muted-foreground w-28 shrink-0 text-xs">{label}</span>
      <span className="bg-success-surface text-success rounded-sm px-1.5 py-0.5 font-mono text-xs">
        {value}
      </span>
    </div>
  );
}

interface DiffRowProps {
  label: string;
  before: string;
  after: string;
}

function DiffRow({ label, before, after }: DiffRowProps): React.ReactElement {
  return (
    <div className="gap-sm flex items-baseline">
      <span className="text-muted-foreground w-28 shrink-0 text-xs">{label}</span>
      <div className="gap-xs flex min-w-0 flex-wrap items-baseline">
        <span className="bg-destructive-surface text-destructive rounded-sm px-1.5 py-0.5 font-mono text-xs line-through decoration-from-font">
          {before}
        </span>
        <ArrowRight02Icon className="text-muted-foreground/60 size-icon-xs shrink-0" />
        <span className="bg-success-surface text-success rounded-sm px-1.5 py-0.5 font-mono text-xs">
          {after}
        </span>
      </div>
    </div>
  );
}

// ─── Single version row ───────────────────────────────────────────────────────

interface VersionRowProps {
  version: CostProfileVersion;
  previousVersion: CostProfileVersion | null;
  isLast: boolean;
}

function VersionRow({ version, previousVersion, isLast }: VersionRowProps): React.ReactElement {
  const t = useTranslations('costs.detail.history');
  const tTypes = useTranslations('costs.types');
  const tChargeBasis = useTranslations('costs.chargeBasis');
  const format = useFormatter();
  const fmt: ValueFormatters = {
    roleLabel: (type) => tTypes(type),
    basisLabel: (basis) => tChargeBasis(basis),
    dateTime: (iso) => format.dateTime(new Date(iso), 'short'),
    quickAmountLabel: t('quickAmountVersionName'),
  };
  const event = classifyEvent(version);
  const Icon = EVENT_ICON[event];
  const isInitialCreate = event === 'created';
  const isStateChange = event === 'archived' || event === 'restored';
  // Filter changedFields → only fields we know how to render. Anything else
  // (e.g. archivedAt on a state-change event we're already conveying via
  // the event label) is suppressed to avoid duplicate / awkward rows.
  const renderedDiffFields = isInitialCreate
    ? null
    : isStateChange
      ? []
      : version.changedFields.filter(isDiffField).filter((f) => f !== 'archivedAt');
  // A change that reads the same on both sides is not shown: an old change between two
  // retired types reads "extra expense" on both sides once they were merged.
  const diffRows = (renderedDiffFields ?? [])
    .map((field) => ({
      field,
      before: previousVersion !== null ? formatValue(previousVersion, field, fmt) : '—',
      after: formatValue(version, field, fmt),
    }))
    .filter((row) => row.before !== row.after);

  return (
    <div className="gap-sm flex items-start">
      {/* Timeline icon dot + connecting line */}
      <div className="relative mt-0.5 flex shrink-0 flex-col items-center self-stretch">
        <div
          className={cn(
            'ring-background flex size-7 items-center justify-center rounded-full ring-4',
            EVENT_DOT_CLASS[event],
          )}
        >
          <Icon className="size-icon-xs" />
        </div>
        {!isLast ? <div className="border-border mt-1 w-px flex-1 border-l border-dashed" /> : null}
      </div>

      <div className="gap-xs flex min-w-0 flex-1 flex-col pb-6">
        {/* Top row: event label + time */}
        <div className="gap-xs flex flex-wrap items-baseline">
          <span className="text-foreground text-sm font-medium">{t(`event.${event}`)}</span>
          <span className="text-muted-foreground/60 text-xs">·</span>
          <TimeAgo value={version.changedAt} className="text-muted-foreground text-xs" />
        </div>

        {/* Changed-by */}
        <div className="gap-xs text-muted-foreground flex items-center text-xs">
          <UserIcon className="size-icon-xs" />
          <span>{changedByLabel(version, t)}</span>
        </div>

        {/* Diff body */}
        {isInitialCreate ? (
          <div className="gap-2xs mt-xs flex flex-col">
            {initialFieldsOf(version).map((field) => {
              const v = version[field];
              if (v === null || v === undefined) return null;
              return (
                <InitialFieldRow
                  key={field}
                  label={t(FIELD_LABEL_KEY[field])}
                  value={formatValue(version, field, fmt)}
                />
              );
            })}
          </div>
        ) : diffRows.length > 0 ? (
          <div className="gap-2xs mt-xs flex flex-col">
            {diffRows.map((row) => (
              <DiffRow
                key={row.field}
                label={t(FIELD_LABEL_KEY[row.field])}
                before={row.before}
                after={row.after}
              />
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

/**
 * Reverse-chronological timeline of cost profile version history with
 * inline diffs. Each entry is classified into a semantic event
 * (created / converted / updated / archived / restored) so the seller reads the
 * timeline as a sequence of actions rather than version numbers.
 *
 * @useWhen displaying the audit history of a cost profile (CostProfileHistoryDisclosure loads and shows it)
 */
export function CostProfileHistoryList({
  versions,
  isLoading,
}: CostProfileHistoryListProps): React.ReactElement {
  const t = useTranslations('costs.detail.history');

  if (isLoading) {
    return <HistorySkeleton />;
  }

  if (versions.length === 0) {
    return (
      <EmptyState
        icon={Clock01Icon}
        title={t('empty.title')}
        description={t('empty.description')}
      />
    );
  }

  // API returns newest-first; index i → previous is index i+1
  return (
    <div className="flex flex-col gap-0">
      {versions.map((version, index) => (
        <VersionRow
          key={version.id}
          version={version}
          previousVersion={versions[index + 1] ?? null}
          isLast={index === versions.length - 1}
        />
      ))}
    </div>
  );
}
