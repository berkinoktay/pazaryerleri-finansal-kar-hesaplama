'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { SHIPPING_SETTINGS_HREF } from '@/lib/shipping-settings-links';
import { useCan } from '@/providers/current-scope';

export interface MissingShippingCounts {
  total: number;
  noDesi: number;
  noCarrier: number;
  ownTariffMissing: number;
  overflow: number;
}

export interface MissingShippingBannerProps {
  counts: MissingShippingCounts;
  /**
   * STORES_CONFIGURE: the links to the shipping settings. Any other role keeps the title,
   * description and reasons without a link to a screen it could not change.
   */
  canOpenShippingSettings: boolean;
}

/**
 * Banner above the products table for variants whose shipping estimate, and so
 * the estimated profit, could not be produced. Two cases:
 *
 *   - Store setup: a NO_CARRIER variant means the store has no default
 *     carrier. That is one store setting, so every variant of the store is
 *     affected and a per-page count would understate it; the banner names the
 *     setting and links to it.
 *   - Per variant: missing desi, a desi above the carrier's range, or a desi
 *     tier the store's own tariff has no price for (OWN_CONTRACT_EMPTY: the
 *     own table can be partly filled, so this is per variant, not per store).
 *     These counts cover the loaded page only (the API has no store-wide
 *     shipping status count yet), and the title says so. When the own tariff
 *     misses a tier, the banner links to the shipping settings where the
 *     table is entered.
 *
 * Both links show only with `canOpenShippingSettings` (the shipping settings'
 * write buttons need STORES_CONFIGURE). The banner stays presentational:
 * `ProductsMissingShippingBanner` below reads the capability and passes it in.
 *
 * Hidden when the page has nothing to report, so it never taunts the seller
 * with an empty-state widget.
 *
 * @useWhen products page top-of-content area, between the page header and the products table
 */
export function MissingShippingBanner({
  counts,
  canOpenShippingSettings,
}: MissingShippingBannerProps): React.ReactElement | null {
  const t = useTranslations('shipping.products.banner');

  if (counts.noCarrier > 0) {
    return (
      <Alert tone="warning">
        <div className="gap-sm flex flex-wrap items-center justify-between">
          <div>
            <AlertTitle>{t('storeSetup.title')}</AlertTitle>
            <AlertDescription>{t('storeSetup.description')}</AlertDescription>
            {canOpenShippingSettings ? null : (
              <AlertDescription>{t('settingsAdminOnly')}</AlertDescription>
            )}
          </div>
          {canOpenShippingSettings ? (
            <Button asChild size="sm" variant="outline">
              <Link href={SHIPPING_SETTINGS_HREF}>{t('storeSetup.cta')}</Link>
            </Button>
          ) : null}
        </div>
      </Alert>
    );
  }

  const variantCount = counts.noDesi + counts.overflow + counts.ownTariffMissing;
  if (variantCount === 0) {
    return null;
  }

  // Only the reasons that actually occur: a "desi eksik (0)" entry is noise
  // and reads as a problem where there is none.
  const reasons = [
    { key: 'reasonNoDesi', count: counts.noDesi },
    { key: 'reasonOverflow', count: counts.overflow },
    { key: 'reasonOwnTariffMissing', count: counts.ownTariffMissing },
  ] as const;
  const breakdown = reasons
    .filter((reason) => reason.count > 0)
    .map((reason) => t(reason.key, { count: reason.count }))
    .join(' · ');

  return (
    <Alert tone="warning">
      <div className="gap-sm flex flex-wrap items-center justify-between">
        <div>
          <AlertTitle>{t('title', { count: variantCount })}</AlertTitle>
          <AlertDescription>{breakdown}</AlertDescription>
          {!canOpenShippingSettings && counts.ownTariffMissing > 0 ? (
            <AlertDescription>{t('settingsAdminOnly')}</AlertDescription>
          ) : null}
        </div>
        {canOpenShippingSettings && counts.ownTariffMissing > 0 ? (
          <Button asChild size="sm" variant="outline">
            <Link href={SHIPPING_SETTINGS_HREF}>{t('ownTariffCta')}</Link>
          </Button>
        ) : null}
      </div>
    </Alert>
  );
}

/**
 * The products page's missing-shipping banner: reads STORES_CONFIGURE from the
 * current scope, so only a role that can change the shipping settings gets the
 * links to them (the precedent of ProfitBlockerActionLink).
 */
export function ProductsMissingShippingBanner({
  counts,
}: {
  counts: MissingShippingCounts;
}): React.ReactElement | null {
  const canOpenShippingSettings = useCan(CAPABILITIES.STORES_CONFIGURE);

  return (
    <MissingShippingBanner counts={counts} canOpenShippingSettings={canOpenShippingSettings} />
  );
}
