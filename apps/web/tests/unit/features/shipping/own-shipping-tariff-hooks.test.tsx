import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { liveKeys } from '@/features/live-performance/query-keys';
import { orderKeys } from '@/features/orders/query-keys';
import { useClearOwnShippingTariff } from '@/features/shipping/hooks/use-clear-own-shipping-tariff';
import { useDownloadOwnShippingTariffTemplate } from '@/features/shipping/hooks/use-download-own-shipping-tariff-template';
import { useImportOwnShippingTariff } from '@/features/shipping/hooks/use-import-own-shipping-tariff';
import { useOwnShippingTariff } from '@/features/shipping/hooks/use-own-shipping-tariff';
import { useRenameOwnShippingTariff } from '@/features/shipping/hooks/use-rename-own-shipping-tariff';
import { shippingKeys } from '@/features/shipping/hooks/use-shipping-carriers';
import { ApiError, type ProblemDetails } from '@/lib/api-error';
import { SHIPPING_DEPENDENT_QUERY_ROOTS } from '@/lib/shipping-dependent-query-roots';

import { validationApiError, problemApiError } from '../../../helpers/api-error';
import { HttpResponse, http, server } from '../../../helpers/msw';

const ORG_ID = '6c2b7a91-3e4d-4f5e-9a8b-7c6d5e4f3a2b';
const STORE_ID = '9d3c1b80-2f5e-4a6b-8c7d-9e0f1a2b3c4d';
const VERSION_ID = '3b8f6a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b';
const TARIFF_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/own-shipping-tariff`;

const TARIFF = {
  version: {
    id: VERSION_ID,
    version: 2,
    title: 'Contract rates',
    effectiveFrom: '2026-11-30T09:15:00.000Z',
    createdAt: '2026-11-30T09:15:00.000Z',
  },
  vatRate: '20',
  rows: [
    { desi: 1, priceNet: '45.5', priceGross: '54.6' },
    { desi: 2, priceNet: '50', priceGross: '60' },
  ],
};

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
// xlsx files are zip archives: "PK\x03\x04" is the ZIP local-file-header magic.
const XLSX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const FILE_NAME = 'kargo-tarifesi.xlsx';
const TEMPLATE_DISPOSITION = 'attachment; filename="kargo-tarifesi-9d3c1b80.xlsx"';

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function xlsxFile(): File {
  return new File([XLSX_BYTES], FILE_NAME, { type: XLSX_TYPE });
}

function problemResponse(error: ApiError): HttpResponse<ProblemDetails> {
  return HttpResponse.json(error.problem, {
    status: error.status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

/**
 * The cached tariff before a write: differs from every answer the write handlers return, so a
 * cache equal to the answer proves the write put it there.
 */
const CACHED_TARIFF = {
  version: { ...TARIFF.version, version: 1, title: 'Old rates' },
  vatRate: '20',
  rows: [{ desi: 1, priceNet: '40', priceGross: '48' }],
};

/**
 * The owning features' roots of every query that shows an order's profit (the orders page and
 * live performance), read from their key factories so a renamed root fails here.
 */
const ORDER_PROFIT_ROOTS = [orderKeys.all, liveKeys.all];

/**
 * Seeds the own tariff, the shipping config and one query under each shipping-dependent root
 * and each order profit root.
 */
function seedWriteDependents(client: QueryClient): void {
  client.setQueryData(shippingKeys.ownTariff(STORE_ID), CACHED_TARIFF);
  client.setQueryData(shippingKeys.config(STORE_ID), {});
  for (const root of SHIPPING_DEPENDENT_QUERY_ROOTS) client.setQueryData([...root], []);
  for (const root of ORDER_PROFIT_ROOTS) client.setQueryData([...root], []);
}

/** The write's answer is the cached tariff, written into the cache rather than refetched. */
function expectTariffCached(client: QueryClient, answer: unknown): void {
  expect(client.getQueryData(shippingKeys.ownTariff(STORE_ID))).toEqual(answer);
  expect(client.getQueryState(shippingKeys.ownTariff(STORE_ID))?.isInvalidated).toBe(false);
}

/** No own tariff write changes the store's shipping config. */
function expectConfigNotInvalidated(client: QueryClient): void {
  expect(client.getQueryState(shippingKeys.config(STORE_ID))?.isInvalidated).toBe(false);
}

function expectDependentRootsInvalidated(client: QueryClient, invalidated: boolean): void {
  for (const root of SHIPPING_DEPENDENT_QUERY_ROOTS) {
    expect(client.getQueryState([...root])?.isInvalidated, root[0]).toBe(invalidated);
  }
}

/**
 * Every own tariff write can move today's and the waiting seller-agreement orders (the API
 * requeues them), so the orders and live performance queries go stale.
 */
function expectOrderProfitRootsInvalidated(client: QueryClient): void {
  for (const root of ORDER_PROFIT_ROOTS) {
    expect(client.getQueryState([...root])?.isInvalidated, root[0]).toBe(true);
  }
}

describe('useOwnShippingTariff', () => {
  it('GETs the current tariff and caches it under shippingKeys.ownTariff', async () => {
    server.use(http.get(TARIFF_URL, () => HttpResponse.json(TARIFF)));
    const client = makeQueryClient();

    const { result } = renderHook(() => useOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(TARIFF);
    expect(client.getQueryData(shippingKeys.ownTariff(STORE_ID))).toEqual(TARIFF);
  });

  it('rejects a 404 problem as an ApiError with its code', async () => {
    server.use(http.get(TARIFF_URL, () => problemResponse(problemApiError(404, 'NOT_FOUND'))));

    const { result } = renderHook(() => useOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ApiError);
    expect(result.current.error instanceof ApiError ? result.current.error.code : null).toBe(
      'NOT_FOUND',
    );
  });
});

describe('useImportOwnShippingTariff', () => {
  it('posts the file as multipart under `file` without a title part when the title is undefined', async () => {
    let contentType: string | null = null;
    let fileName: string | null = null;
    let rawBody = '';
    server.use(
      http.post(`${TARIFF_URL}/import`, async ({ request }) => {
        contentType = request.headers.get('content-type');
        rawBody = await request.clone().text();
        const file = (await request.formData()).get('file');
        fileName = file instanceof File ? file.name : null;
        return HttpResponse.json(TARIFF, { status: 201 });
      }),
    );

    const { result } = renderHook(() => useImportOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate({ file: xlsxFile() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(contentType).toMatch(/^multipart\/form-data/);
    expect(fileName).toBe(FILE_NAME);
    // The field is left out entirely: the route keeps the current title only then.
    expect(rawBody).not.toContain('name="title"');
    expect(result.current.data).toEqual(TARIFF);
  });

  it('sends the title part when given, an empty one too (an empty title clears it)', async () => {
    const rawBodies: string[] = [];
    server.use(
      http.post(`${TARIFF_URL}/import`, async ({ request }) => {
        // The parsed form of the test environment drops an empty part, so the raw body is
        // where a sent empty field shows.
        rawBodies.push(await request.text());
        return HttpResponse.json(TARIFF, { status: 201 });
      }),
    );

    const { result } = renderHook(() => useImportOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    await result.current.mutateAsync({ file: xlsxFile(), title: 'New rates' });
    await result.current.mutateAsync({ file: xlsxFile(), title: '' });

    expect(rawBodies).toHaveLength(2);
    expect(rawBodies[0]).toContain('name="title"');
    expect(rawBodies[0]).toContain('New rates');
    expect(rawBodies[1]).toContain('name="title"');
  });

  it('caches the answered tariff, invalidates every shipping-dependent and order profit root and leaves the shipping config alone', async () => {
    server.use(http.post(`${TARIFF_URL}/import`, () => HttpResponse.json(TARIFF, { status: 201 })));
    const client = makeQueryClient();
    seedWriteDependents(client);

    const { result } = renderHook(() => useImportOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });
    result.current.mutate({ file: xlsxFile() });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectTariffCached(client, TARIFF);
    expectDependentRootsInvalidated(client, true);
    expectOrderProfitRootsInvalidated(client);
    expectConfigNotInvalidated(client);
  });

  it('rejects a 422 as an ApiError carrying the row issues, and leaves the global toast on', async () => {
    const refusal = validationApiError([
      {
        field: 'rows.3.desi',
        code: 'OWN_TARIFF_DESI_INVALID',
        meta: { row: 3, max: 1000 },
      },
    ]);
    server.use(http.post(`${TARIFF_URL}/import`, () => problemResponse(refusal)));
    const client = makeQueryClient();

    const { result } = renderHook(() => useImportOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });
    result.current.mutate({ file: xlsxFile() });

    await waitFor(() => expect(result.current.isError).toBe(true));
    const error = result.current.error;
    expect(error).toBeInstanceOf(ApiError);
    if (!(error instanceof ApiError)) throw new Error('expected ApiError');
    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.problem.errors).toEqual(refusal.problem.errors);
    // VALIDATION_ERROR is already silent globally; a mutation-wide `meta.silent` would also
    // silence a 503 or a 403, which must still toast.
    const mutation = client.getMutationCache().getAll()[0];
    expect(mutation?.options.meta?.['silent']).toBeUndefined();
  });
});

describe('useClearOwnShippingTariff', () => {
  it('DELETEs, resolves and caches the new (empty) tariff and invalidates the dependent and order profit roots', async () => {
    const cleared = { ...TARIFF, rows: [] };
    let requests = 0;
    server.use(
      http.delete(TARIFF_URL, () => {
        requests += 1;
        return HttpResponse.json(cleared);
      }),
    );
    const client = makeQueryClient();
    seedWriteDependents(client);

    const { result } = renderHook(() => useClearOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requests).toBe(1);
    expect(result.current.data).toEqual(cleared);
    expectTariffCached(client, cleared);
    expectDependentRootsInvalidated(client, true);
    expectOrderProfitRootsInvalidated(client);
    expectConfigNotInvalidated(client);
  });

  it('resolves null on a 204 (nothing to clear) as a success', async () => {
    server.use(http.delete(TARIFF_URL, () => new HttpResponse(null, { status: 204 })));

    const { result } = renderHook(() => useClearOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toBeNull();
  });

  it('on a 204 never caches null: it invalidates the cached tariff, the dependent and the order profit roots', async () => {
    server.use(http.delete(TARIFF_URL, () => new HttpResponse(null, { status: 204 })));
    const client = makeQueryClient();
    seedWriteDependents(client);

    const { result } = renderHook(() => useClearOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    // No body to cache: the cached tariff stays as it was and is marked stale for a refetch.
    expect(client.getQueryData(shippingKeys.ownTariff(STORE_ID))).toEqual(CACHED_TARIFF);
    expect(client.getQueryState(shippingKeys.ownTariff(STORE_ID))?.isInvalidated).toBe(true);
    // The cached tariff may have been out of date, so whatever it priced is refetched too.
    expectDependentRootsInvalidated(client, true);
    expectOrderProfitRootsInvalidated(client);
    expectConfigNotInvalidated(client);
  });

  it('rejects a 403 problem as an ApiError', async () => {
    server.use(http.delete(TARIFF_URL, () => problemResponse(problemApiError(403, 'FORBIDDEN'))));

    const { result } = renderHook(() => useClearOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error instanceof ApiError ? result.current.error.code : null).toBe(
      'FORBIDDEN',
    );
  });
});

describe('useRenameOwnShippingTariff', () => {
  it('PATCHes the title as JSON, resolves and caches the tariff, and invalidates only the order profit roots', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.patch(TARIFF_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(TARIFF);
      }),
    );
    const client = makeQueryClient();
    seedWriteDependents(client);

    const { result } = renderHook(() => useRenameOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(client),
    });
    await result.current.mutateAsync('Contract rates');
    await result.current.mutateAsync(null);

    expect(bodies).toEqual([{ title: 'Contract rates' }, { title: null }]);
    await waitFor(() => expect(result.current.data).toEqual(TARIFF));
    expectTariffCached(client, TARIFF);
    // A rename changes no price: nothing that prices shipping from the current table goes
    // stale. It is still a new version, and an order's shipping lines record the version that
    // priced them, so the API recomputes the orders it reaches and their queries go stale.
    expectDependentRootsInvalidated(client, false);
    expectOrderProfitRootsInvalidated(client);
    expectConfigNotInvalidated(client);
  });

  it('rejects a 422 title issue as an ApiError', async () => {
    const refusal = validationApiError([{ field: 'title', code: 'NAME_TOO_LONG' }]);
    server.use(http.patch(TARIFF_URL, () => problemResponse(refusal)));

    const { result } = renderHook(() => useRenameOwnShippingTariff(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate('x');

    await waitFor(() => expect(result.current.isError).toBe(true));
    const error = result.current.error;
    if (!(error instanceof ApiError)) throw new Error('expected ApiError');
    expect(error.problem.errors).toEqual(refusal.problem.errors);
  });
});

describe('useDownloadOwnShippingTariffTemplate', () => {
  it('GETs the template and resolves the bytes and the Content-Disposition name', async () => {
    server.use(
      http.get(
        `${TARIFF_URL}/template`,
        () =>
          new HttpResponse(XLSX_BYTES, {
            status: 200,
            headers: { 'content-type': XLSX_TYPE, 'content-disposition': TEMPLATE_DISPOSITION },
          }),
      ),
    );

    const { result } = renderHook(() => useDownloadOwnShippingTariffTemplate(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.blob).toBeInstanceOf(Blob);
    expect(result.current.data?.blob.size).toBe(XLSX_BYTES.byteLength);
    expect(result.current.data?.filename).toBe('kargo-tarifesi-9d3c1b80.xlsx');
  });

  it('rejects a JSON problem as an ApiError with its code', async () => {
    server.use(
      http.get(`${TARIFF_URL}/template`, () =>
        problemResponse(problemApiError(429, 'RATE_LIMITED')),
      ),
    );

    const { result } = renderHook(() => useDownloadOwnShippingTariffTemplate(ORG_ID, STORE_ID), {
      wrapper: makeWrapper(makeQueryClient()),
    });
    result.current.mutate();

    await waitFor(() => expect(result.current.isError).toBe(true));
    const error = result.current.error;
    if (!(error instanceof ApiError)) throw new Error('expected ApiError');
    expect(error.status).toBe(429);
    expect(error.code).toBe('RATE_LIMITED');
  });
});
