'use client';

import { useMutation, type UseMutationResult } from '@tanstack/react-query';

import type { DownloadedFile } from '@/lib/binary-download';

import { downloadOwnShippingTariffTemplate } from '../api/download-own-shipping-tariff-template.api';

/**
 * Mutation hook for downloading the own shipping tariff workbook. A mutation (not a bare call
 * from the click handler) so a refusal reaches the global toast and the button can show the
 * pending state; the caller hands the resolved file to `downloadBlob`. Reads only, so nothing
 * is invalidated.
 */
export function useDownloadOwnShippingTariffTemplate(
  orgId: string,
  storeId: string,
): UseMutationResult<DownloadedFile, Error, void> {
  return useMutation<DownloadedFile, Error, void>({
    mutationFn: () => downloadOwnShippingTariffTemplate(orgId, storeId),
  });
}
