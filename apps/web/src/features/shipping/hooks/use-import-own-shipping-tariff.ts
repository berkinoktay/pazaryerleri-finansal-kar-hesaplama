'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { importOwnShippingTariff } from '../api/import-own-shipping-tariff.api';
import type { ImportOwnShippingTariffInput, OwnShippingTariff } from '../types/shipping.types';

import { invalidateAfterOwnTariffWrite } from './invalidate-own-tariff-write';

/**
 * Mutation hook for uploading the own shipping tariff workbook. On success it marks the
 * tariff, the shipping config and every shipping-dependent query stale.
 *
 * No `meta.silent`: the upload dialog renders the `422 VALIDATION_ERROR` row issues and the
 * `413` inline, and the global pipeline already leaves both codes alone (`SILENT_CODES`). A
 * mutation-wide `meta.silent` would also hide every other refusal (`503 IMPORT_BUSY`, `403`,
 * a network error), which must still toast.
 */
export function useImportOwnShippingTariff(
  orgId: string,
  storeId: string,
): UseMutationResult<OwnShippingTariff, Error, ImportOwnShippingTariffInput> {
  const queryClient = useQueryClient();
  return useMutation<OwnShippingTariff, Error, ImportOwnShippingTariffInput>({
    mutationFn: (input) => importOwnShippingTariff(orgId, storeId, input),
    onSuccess: () => invalidateAfterOwnTariffWrite(queryClient, storeId),
  });
}
