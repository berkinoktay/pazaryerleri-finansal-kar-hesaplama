'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { useQueryClient } from '@tanstack/react-query';
import { Tick02Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Currency } from '@/components/patterns/currency';
import { EmptyState } from '@/components/patterns/empty-state';
import { ImageCell } from '@/components/patterns/image-cell';
import { UnmatchedVariantBadge } from '@/components/patterns/unmatched-variant-badge';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { CostCellPopover } from '@/features/costs/components/cost-cell-popover';
import { DesiCellPopover } from '@/features/products/components/desi-cell-popover';
import { ApiError } from '@/lib/api-error';
import { useCan } from '@/providers/current-scope';

import { useBufferDetail } from '../hooks/use-buffer-detail';
import { liveKeys } from '../query-keys';

interface BufferOrderDetailProps {
  orgId: string;
  storeId: string;
  bufferId: string;
}

/**
 * Lines of a pending (buffer) order. Each line leads with the product image
 * (a placeholder when there is none). Each resolved line shows only what it
 * is still missing (cost, desi, or both; flags come from the backend), else a
 * quiet "ready" mark. An unresolved line shows only its status badge, in one
 * of two states the backend decides: still waiting for a catalog match, or
 * confirmed absent from the marketplace catalog (`vendorMissing`), which does
 * not resolve on its own. Either way the line still holds the order, so the
 * order-level notice stays "pending". A cost or desi saved here refreshes the
 * live queries directly: while the order still waits on another input its
 * buffer row does not change, so no realtime event arrives. Both inputs need
 * DATA_WRITE: a member who cannot write sees what is missing as text, with no
 * button (UX only; the backend refuses the write).
 */
export function BufferOrderDetail({
  orgId,
  storeId,
  bufferId,
}: BufferOrderDetailProps): React.ReactElement {
  const t = useTranslations('livePerformance.orderDetail.buffer');
  const tCommon = useTranslations('common');
  const query = useBufferDetail(orgId, storeId, bufferId);
  const canWrite = useCan(CAPABILITIES.DATA_WRITE);
  const queryClient = useQueryClient();
  // The cost and desi write hooks already refresh the live root before this
  // callback runs; `cancelRefetch: false` joins that in-flight fetch instead
  // of cancelling it and sending a second request.
  const refreshLive = React.useCallback(
    () => void queryClient.invalidateQueries({ queryKey: liveKeys.all }, { cancelRefetch: false }),
    [queryClient],
  );

  if (query.isLoading) {
    // Mirrors the loaded layout: a single-line Alert bar, then a table stub
    // (one header line + a few row-height lines) so nothing shifts on load.
    return (
      <div role="status" aria-busy aria-label={tCommon('loading')} className="gap-md flex flex-col">
        <Skeleton radius="lg" className="h-12 w-full" />
        <div className="gap-sm flex flex-col">
          <Skeleton className="h-4 w-2/5" />
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12 w-full" />
          ))}
        </div>
      </div>
    );
  }

  // A 404 means the worker promoted the order and deleted its buffer entry
  // (typically right after the last missing input was entered here); the page
  // then follows the Sheet to the order's new row. Not a failure, so no error.
  if (query.error instanceof ApiError && query.error.code === 'NOT_FOUND') {
    return (
      <Alert tone="info" size="md">
        <AlertDescription>{t('noLongerWaiting')}</AlertDescription>
      </Alert>
    );
  }

  if (query.error !== null || query.data === undefined) {
    return (
      <Alert tone="destructive" size="md">
        <AlertDescription>{t('loadError')}</AlertDescription>
      </Alert>
    );
  }

  const detail = query.data;
  // Every line is matched to a variant and has its cost and desi: the order is
  // about to be promoted. An unmatched line is never ready, even when the API
  // (two separate queries, so a race is possible) flags no gap on it.
  const isReady =
    detail.lines.length > 0 &&
    detail.lines.every(
      (l) => l.variantId !== null && !l.isCostMissing && !l.isDimensionalWeightMissing,
    );

  return (
    <div className="gap-md flex flex-col">
      {isReady ? (
        <Alert tone="info" size="md">
          <AlertDescription>{t('readyNotice')}</AlertDescription>
        </Alert>
      ) : (
        <Alert tone="warning" size="md">
          <AlertDescription>{t('pendingNotice')}</AlertDescription>
        </Alert>
      )}
      {detail.lines.length === 0 ? (
        <EmptyState title={t('columns.product')} embedded />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('columns.product')}</TableHead>
              <TableHead className="phone:hidden text-right">{t('columns.quantity')}</TableHead>
              <TableHead className="text-right">{t('columns.lineSaleGross')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {detail.lines.map((line) => (
              <TableRow key={line.barcode}>
                <TableCell>
                  <div className="gap-sm flex items-center">
                    <ImageCell src={line.thumbUrl} alt={line.productName} size="sm" />
                    <div className="gap-3xs flex min-w-0 flex-col">
                      <span className="font-medium wrap-anywhere">{line.productName}</span>
                      {line.variantId === null ? (
                        <UnmatchedVariantBadge
                          className="w-fit"
                          vendorMissing={line.vendorMissing}
                        />
                      ) : (
                        <div className="gap-xs flex flex-wrap items-center">
                          {!line.isCostMissing ? null : canWrite ? (
                            <CostCellPopover
                              orgId={orgId}
                              storeId={storeId}
                              variantId={line.variantId}
                              onChanged={refreshLive}
                            >
                              <Button variant="outline" size="sm" data-row-action>
                                {t('addCost')}
                              </Button>
                            </CostCellPopover>
                          ) : (
                            <MissingInput label={t('costMissing')} />
                          )}
                          {!line.isDimensionalWeightMissing ? null : canWrite ? (
                            <DesiCellPopover
                              orgId={orgId}
                              storeId={storeId}
                              variant={{
                                id: line.variantId,
                                dimensionalWeight: line.dimensionalWeight,
                                syncedDimensionalWeight: line.syncedDimensionalWeight,
                                isDimensionalWeightOverridden: line.isDimensionalWeightOverridden,
                              }}
                              onSaved={refreshLive}
                            >
                              <Button variant="outline" size="sm" data-row-action>
                                {t('addDesi')}
                              </Button>
                            </DesiCellPopover>
                          ) : (
                            <MissingInput label={t('desiMissing')} />
                          )}
                          {!line.isCostMissing && !line.isDimensionalWeightMissing ? (
                            <span className="text-muted-foreground gap-3xs inline-flex items-center text-xs">
                              <Tick02Icon aria-hidden className="size-icon-xs text-success" />
                              {t('lineReady')}
                            </span>
                          ) : null}
                        </div>
                      )}
                      <span className="text-2xs text-muted-foreground wrap-anywhere tabular-nums">
                        {line.barcode}
                      </span>
                    </div>
                  </div>
                </TableCell>
                <TableCell className="phone:hidden text-right tabular-nums">
                  {line.quantity}
                </TableCell>
                <TableCell className="text-right">
                  <Currency value={line.lineSaleGross} />
                  {/* The phone sheet has no room for a quantity column next to a long amount. */}
                  <span className="text-2xs text-muted-foreground phone:block hidden tabular-nums">
                    {t('lineQuantity', { count: line.quantity })}
                  </span>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

/** A missing input named as text, for a member who cannot write it. */
function MissingInput({ label }: { label: string }): React.ReactElement {
  return <span className="text-muted-foreground text-xs">{label}</span>;
}
