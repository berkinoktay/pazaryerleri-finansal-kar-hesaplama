'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import {
  COST_POPOVER_CONTENT_CLASS,
  CostLineList,
  CostLineRow,
  CostPopoverLoadError,
  CostPopoverSection,
  CostPopoverTitleRow,
  CostTotalRow,
  PerOrderNote,
} from '@/features/costs/components/cost-cell-popover';
import { useVariantCostProfiles } from '@/features/costs/hooks/use-variant-cost-profiles';
import { CostProfileType, isPurchaseProfile } from '@/features/costs/types/cost-profile.types';

export interface CostBreakdownPopoverProps {
  orgId: string;
  variantId: string;
  /** The product label shown as the panel title. */
  title: string;
  /** The trigger: the cost cell's details button. */
  children: React.ReactNode;
}

/**
 * The read-only cost breakdown of a variant, for a member who cannot write: which costs make
 * up the total, in the same frame as the writer's cost popover (title, width and height,
 * scroll).
 *
 * Composition (top -> bottom):
 *   Title row (the product label and how many profiles are attached)
 *   Purchase cost: the quick amount (with its VAT rate) and the purchase cost profiles (with
 *     the quantity of a link other than 1), or a "no purchase cost" line
 *   Extra expenses: the attached profiles of every other type, or an empty line
 *   Total unit cost, and the sum of the expenses charged once per order when there are any (the
 *     backend totals, a skeleton while the read runs)
 *
 * It reads the variant's costs only while open, and has no form, no picker, no footer and
 * no write: the rows are text only.
 */
export function CostBreakdownPopover({
  orgId,
  variantId,
  title,
  children,
}: CostBreakdownPopoverProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tCommon = useTranslations('common');
  const titleId = React.useId();
  const [open, setOpen] = React.useState(false);
  const breakdownQuery = useVariantCostProfiles(open ? { orgId, variantId } : null);

  const breakdown = breakdownQuery.data;
  // A read that failed with nothing cached is not "no cost": one neutral line instead.
  const readFailed = breakdownQuery.isError && breakdown === undefined;
  const profiles = breakdown?.data ?? [];
  const purchaseProfiles = profiles.filter(isPurchaseProfile);
  const extraProfiles = profiles.filter((profile) => !isPurchaseProfile(profile));
  const quickAmount = breakdown?.quickAmount ?? null;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent
        align="start"
        sideOffset={6}
        aria-labelledby={titleId}
        className={COST_POPOVER_CONTENT_CLASS}
      >
        <CostPopoverTitleRow title={title} titleId={titleId} attachedCount={profiles.length} />

        {readFailed ? (
          <CostPopoverLoadError />
        ) : (
          <>
            <CostPopoverSection heading={t('sections.purchase')} first>
              {breakdown === undefined ? (
                <Skeleton label={tCommon('loading')} className="h-8 w-full" />
              ) : quickAmount === null && purchaseProfiles.length === 0 ? (
                // Costed by extra expenses only: no purchase cost to list.
                <p className="text-muted-foreground text-xs">{t('purchaseEmpty')}</p>
              ) : (
                <CostLineList>
                  {quickAmount !== null ? (
                    <CostLineRow
                      type={CostProfileType.COGS}
                      name={t('quickAmountLabel')}
                      amountGross={quickAmount.amountGross}
                      detail={t('vatIncluded', { rate: quickAmount.vatRate })}
                    />
                  ) : null}
                  {purchaseProfiles.map((profile) => (
                    <CostLineRow
                      key={profile.id}
                      type={profile.type}
                      name={profile.name}
                      amountGross={profile.amountGross}
                      detail={
                        profile.linkQuantity === 1
                          ? undefined
                          : t('linkQuantity', { count: profile.linkQuantity })
                      }
                    />
                  ))}
                </CostLineList>
              )}
            </CostPopoverSection>

            <CostPopoverSection heading={t('sections.extras')}>
              {breakdown === undefined ? (
                <Skeleton className="h-8 w-4/5" />
              ) : extraProfiles.length === 0 ? (
                <p className="text-muted-foreground text-xs">{t('extrasEmpty')}</p>
              ) : (
                <CostLineList>
                  {extraProfiles.map((profile) => (
                    <CostLineRow
                      key={profile.id}
                      type={profile.type}
                      name={profile.name}
                      amountGross={profile.amountGross}
                      secondLine={<PerOrderNote profile={profile} />}
                    />
                  ))}
                </CostLineList>
              )}
            </CostPopoverSection>

            <CostTotalRow
              currentCostTry={breakdown?.currentCostTry ?? null}
              perOrderCostTry={breakdown?.perOrderCostTry ?? null}
              pending={breakdownQuery.isFetching}
            />
          </>
        )}
      </PopoverContent>
    </Popover>
  );
}
