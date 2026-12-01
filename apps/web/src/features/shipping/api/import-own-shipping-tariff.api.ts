import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';
import { toMultipartFormData } from '@/lib/multipart-form-data';

import { OWN_TARIFF_FILE_FIELD, OWN_TARIFF_TITLE_FIELD } from '../lib/own-tariff-form-fields';
import type { ImportOwnShippingTariffInput, OwnShippingTariff } from '../types/shipping.types';

/**
 * POST /v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/import
 *
 * Uploads the filled-in tariff workbook as `multipart/form-data` and resolves the new current
 * tariff. Title rule of the route: WITHOUT a `title` field the new version keeps the current
 * title, while a sent `title` replaces it and an empty one clears it. So `input.title`
 * undefined leaves the field out, and a string (an empty one too) is sent. A refused file
 * throws the API's error as an `ApiError` (a `422 VALIDATION_ERROR` with row issues, the
 * `413`, ...).
 */
export async function importOwnShippingTariff(
  orgId: string,
  storeId: string,
  input: ImportOwnShippingTariffInput,
): Promise<OwnShippingTariff> {
  const { data, error, response } = await apiClient.POST(
    '/v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/import',
    {
      params: { path: { orgId, storeId } },
      // Only satisfies the generated request type; the serializer builds the wire body.
      body: { file: input.file.name },
      bodySerializer: () =>
        toMultipartFormData(OWN_TARIFF_FILE_FIELD, input.file, {
          [OWN_TARIFF_TITLE_FIELD]: input.title,
        }),
    },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
