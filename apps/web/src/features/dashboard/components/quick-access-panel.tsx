import { useTranslations } from 'next-intl';

import { QUICK_ACCESS_ITEMS } from '@/features/dashboard/lib/quick-access-items';
import { Link } from '@/i18n/navigation';
import { cn } from '@/lib/utils';

/**
 * Top-of-Dashboard quick-access row: three link cards to the lists that usually need
 * attention (pending orders, products missing a cost, open returns). No counts yet; they
 * arrive with a later dashboard data source. Replaces the old DashboardContextMiddle which
 * used to live in the 3-rail's ContextRail middle slot.
 */
export function QuickAccessPanel(): React.ReactElement {
  const t = useTranslations('dashboard.quickAccess');

  return (
    <div className="gap-xs grid grid-cols-1 md:grid-cols-3">
      {QUICK_ACCESS_ITEMS.map((item) => (
        <Link
          key={item.key}
          href={item.href}
          className={cn(
            'border-border bg-card hover:bg-muted duration-fast p-md gap-3xs flex flex-col rounded-md border transition-colors',
            'focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-none',
          )}
        >
          <span className="text-foreground text-sm font-medium">{t(`${item.key}.label`)}</span>
          <span className="text-muted-foreground text-xs">{t(`${item.key}.cta`)}</span>
        </Link>
      ))}
    </div>
  );
}
