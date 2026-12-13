'use client';

import { useTranslations } from 'next-intl';

import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';

import type { ShippingTariffSource } from '../types/shipping.types';

interface ShippingTariffSourceSegmentProps {
  value: ShippingTariffSource;
  onChange: (next: ShippingTariffSource) => void;
  /** Locks both options, so a reader sees the saved source without changing it. */
  disabled?: boolean;
}

/** Narrows a Tabs value to the tariff source union; any other value is ignored. */
function isShippingTariffSource(value: string): value is ShippingTariffSource {
  return value === 'TRENDYOL_CONTRACT' || value === 'OWN_CONTRACT';
}

/**
 * Two-option segmented control for picking the shipping tariff source.
 * Wraps the `pill` variant of the Tabs primitive (token-driven, light
 * + dark mode shadow tuned for raised-surface contrast). The segment
 * is presentation-only — it owns no state; the parent form controls
 * the active value and reacts to changes.
 */
export function ShippingTariffSourceSegment({
  value,
  onChange,
  disabled = false,
}: ShippingTariffSourceSegmentProps): React.ReactElement {
  const t = useTranslations('shipping.settings.source');

  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        if (isShippingTariffSource(next)) onChange(next);
      }}
    >
      <TabsList className="w-full">
        <TabsTrigger value="TRENDYOL_CONTRACT" className="flex-1" disabled={disabled}>
          {t('trendyol')}
        </TabsTrigger>
        <TabsTrigger value="OWN_CONTRACT" className="flex-1" disabled={disabled}>
          {t('ownContract')}
        </TabsTrigger>
      </TabsList>
    </Tabs>
  );
}
