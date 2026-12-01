import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';
import { filenameFromDisposition, type DownloadedFile } from '@/lib/binary-download';

/**
 * GET /v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/template
 *
 * Returns the own shipping tariff workbook (the template, prefilled with the current version's
 * prices) and the server-chosen filename.
 *
 * Binary-download convention (same as the campaign exports): the endpoint returns a file on
 * success but a JSON ProblemDetails on error. With `parseAs: 'stream'` openapi-fetch leaves a
 * successful body unread, so the status decides: on success the `Blob` is read; on failure
 * openapi-fetch has already parsed the JSON problem into `error`, which `throwApiError` takes as
 * it is. A failure with an empty body leaves `error` undefined, which is why the status, not
 * `error`, is checked.
 */
export async function downloadOwnShippingTariffTemplate(
  orgId: string,
  storeId: string,
): Promise<DownloadedFile> {
  const { error, response } = await apiClient.GET(
    '/v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/template',
    { params: { path: { orgId, storeId } }, parseAs: 'stream' },
  );
  if (error !== undefined || !response.ok) throwApiError(error, response);
  const blob = await response.blob();
  return { blob, filename: filenameFromDisposition(response.headers.get('Content-Disposition')) };
}
