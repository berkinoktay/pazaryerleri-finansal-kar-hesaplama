'use client';

import { useFormatter, useTranslations } from 'next-intl';
import * as React from 'react';

import { formatCurrency } from '@pazarsync/utils';

import { Currency } from '@/components/patterns/currency';
import { AllocationLine, AllocationSectionLabel } from '@/components/patterns/profit-allocation';
import { SignedAmount } from '@/components/patterns/signed-amount';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { EM_DASH } from '@/lib/format-percent';

import { type OrderItemDetail } from '../api/get-order.api';

type CostComponents = NonNullable<OrderItemDetail['costComponents']>;
type UnitCostComponent = CostComponents['purchase'][number];
type PerOrderCostComponent = CostComponents['perOrderExpenses'][number];
type CostReturn = NonNullable<CostComponents['returned']>;

export interface OrderItemCostBreakdownProps {
  item: OrderItemDetail;
  /** The order is out of profit scope: a missing cost is a neutral note, not a warning. */
  profitExcluded?: boolean;
}

/**
 * Every cost of one product in the order: the purchase cost, the extra expenses for each
 * unit, its share of the per-order expenses, what a return took back and the total. Open
 * from the start, so the seller reads the cost without a click.
 *
 * Each amount is a field of the response; nothing is added or divided here.
 *
 * @useWhen showing what the cost of an order's product is made of
 */
export function OrderItemCostBreakdown({
  item,
  profitExcluded = false,
}: OrderItemCostBreakdownProps): React.ReactElement {
  const t = useTranslations('orderDetail.items.costBreakdown');
  const tItems = useTranslations('orderDetail.items');
  const components = item.costComponents;

  if (components === null) {
    return <BreakdownNote>{t('unavailable')}</BreakdownNote>;
  }

  const { purchase, perUnitExtras, perOrderExpenses, returned, totalGross } = components;
  const hasNoComponent =
    purchase.length === 0 && perUnitExtras.length === 0 && perOrderExpenses.length === 0;
  // A cancelled order or product: a cost may be linked, none was charged.
  if (hasNoComponent && totalGross !== null) {
    return <BreakdownNote>{t('empty')}</BreakdownNote>;
  }

  return (
    <Collapsible defaultOpen className="border-border-muted pt-xs border-t">
      <CollapsibleTrigger
        className="cursor-pointer px-0 pointer-coarse:min-h-11"
        // Every product has this toggle; the product's name tells them apart.
        aria-label={`${t('toggle')}: ${item.variant?.productName ?? tItems('unknownVariant')}`}
      >
        {t('toggle')}
      </CollapsibleTrigger>
      <CollapsibleContent className="gap-md pt-2xs flex flex-col">
        <UnitCostGroup
          label={t('groups.purchase')}
          plainName={t('plainPurchaseName')}
          components={purchase}
          orderedQuantity={item.quantity}
        />
        <UnitCostGroup
          label={t('groups.perUnit')}
          plainName={t('plainExtraName')}
          components={perUnitExtras}
          orderedQuantity={item.quantity}
        />
        <PerOrderCostGroup components={perOrderExpenses} />
        {returned !== null ? <ReturnedCostLine returned={returned} /> : null}
        <div className="border-border-muted pt-sm border-t">
          <AllocationLine label={t('total')} emphasis wrap>
            {totalGross !== null ? (
              <Currency value={totalGross} />
            ) : item.unitCostSnapshotGross === null ? (
              <MissingCostLabel profitExcluded={profitExcluded} />
            ) : (
              EM_DASH
            )}
          </AllocationLine>
        </div>
        {/* It speaks of the amounts above, so it needs some. */}
        {hasNoComponent ? null : (
          <p className="text-2xs text-muted-foreground">{t('unitCostNote')}</p>
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

/**
 * Stands in for the cost of a product whose purchase cost is missing: a warning, or a
 * neutral note when the order is out of profit scope and the cost can no longer be entered.
 */
export function MissingCostLabel({
  profitExcluded,
}: {
  profitExcluded: boolean;
}): React.ReactElement {
  const t = useTranslations('orderDetail.items');
  return profitExcluded ? (
    <span className="text-muted-foreground">{t('costFrozen')}</span>
  ) : (
    <span className="text-warning">{t('costMissing')}</span>
  );
}

/** The one line shown in place of a breakdown. */
function BreakdownNote({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <p className="border-border-muted pt-sm text-muted-foreground border-t text-xs">{children}</p>
  );
}

function CostGroup({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}): React.ReactElement {
  return (
    <div className="gap-xs flex flex-col">
      <AllocationSectionLabel label={label} />
      {children}
    </div>
  );
}

/** The costs charged for each unit sold; renders nothing when there is none. */
function UnitCostGroup({
  label,
  plainName,
  components,
  orderedQuantity,
}: {
  label: string;
  /** Names a component whose own name is not known. */
  plainName: string;
  components: UnitCostComponent[];
  orderedQuantity: number;
}): React.ReactElement | null {
  const t = useTranslations('orderDetail.items.costBreakdown');
  const formatter = useFormatter();

  if (components.length === 0) return null;

  const detailOf = ({ unitAmountGross, linkQuantity }: UnitCostComponent): string | undefined => {
    // A profit line can lack either one; half of the sentence would mislead.
    if (unitAmountGross === null || linkQuantity === null) return undefined;
    const unitAmount = formatCurrency(unitAmountGross);
    const quantity = formatter.number(orderedQuantity, 'integer');
    return linkQuantity === 1
      ? t('unitDetail', { unitAmount, quantity })
      : t('unitDetailWithLink', {
          unitAmount,
          linkQuantity: formatter.number(linkQuantity, 'integer'),
          quantity,
        });
  };

  return (
    <CostGroup label={label}>
      {components.map((component, index) => (
        <AllocationLine
          key={`${component.versionId}-${index}`}
          label={component.quickAmount ? t('quickAmountName') : (component.name ?? plainName)}
          detail={detailOf(component)}
          wrap
        >
          <Currency value={component.totalGross} />
        </AllocationLine>
      ))}
    </CostGroup>
  );
}

/** This product's shares of the costs charged once per order; nothing when there is none. */
function PerOrderCostGroup({
  components,
}: {
  components: PerOrderCostComponent[];
}): React.ReactElement | null {
  const t = useTranslations('orderDetail.items.costBreakdown');

  if (components.length === 0) return null;

  return (
    <CostGroup label={t('groups.perOrder')}>
      {components.map((component, index) => (
        <AllocationLine
          key={`${component.versionId}-${index}`}
          label={component.name ?? t('plainExtraName')}
          detail={t('perOrderDetail', {
            // An unknown count reads like one product: the text then claims no split.
            itemCount: component.sharedByItemCount ?? 1,
            orderAmount: formatCurrency(component.orderAmountGross),
          })}
          wrap
        >
          {component.shareGross !== null ? <Currency value={component.shareGross} /> : EM_DASH}
        </AllocationLine>
      ))}
    </CostGroup>
  );
}

function ReturnedCostLine({ returned }: { returned: CostReturn }): React.ReactElement {
  const t = useTranslations('orderDetail.items.costBreakdown');
  const formatter = useFormatter();

  const { gross, purchaseCostOnly, quantity } = returned;
  const label =
    quantity === null
      ? t(purchaseCostOnly ? 'returnedPurchaseOnlyNoCount' : 'returnedAllNoCount')
      : t(purchaseCostOnly ? 'returnedPurchaseOnly' : 'returnedAll', {
          quantity: formatter.number(quantity, 'integer'),
        });

  return (
    <AllocationLine label={label} wrap>
      <SignedAmount value={gross} positive={false} />
    </AllocationLine>
  );
}
