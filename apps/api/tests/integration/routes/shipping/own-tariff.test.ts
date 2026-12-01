/**
 * Integration test: the seller's own shipping tariff routes (A project PR-6a).
 *
 *   GET    /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff
 *   GET    /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff/template
 *   POST   /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff/import
 *   DELETE /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff
 *   PATCH  /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff
 *
 * Every write appends a version; the response is the store's current version with its
 * rows (VAT excluded, and VAT included at the SHIPPING fee definition's rate in force).
 * The row-level grammar of an upload is pinned by the unit test of the file module;
 * this file proves it reaches the wire unchanged, never writes on a refusal and never
 * answers 500.
 */

import { z } from '@hono/zod-openapi';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { readWorkbookGrid } from '@pazarsync/spreadsheet';
import { buildXlsxFixture, worksheetXml } from '@pazarsync/spreadsheet/testing';
import { UPLOAD_NAME_MAX_LENGTH, WORKBOOK_UPLOAD_MAX_BYTES } from '@pazarsync/utils';

import { createApp } from '@/app';
import { OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI } from '@/config/own-shipping-tariff';
import { OWN_SHIPPING_TARIFF_LABELS } from '@/config/own-shipping-tariff.labels';
import { RATE_LIMITS } from '@/config/rate-limits';
import { MULTIPART_OVERHEAD_BYTES } from '@/config/workbook-limits';
import { _resetRateLimitStoreForTests } from '@/middleware/rate-limit.middleware';
import { XLSX_MIME } from '@/workbooks/download';

import { bearer, createAuthenticatedTestUser } from '../../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import {
  createFeeDefinition,
  createMembership,
  createMemberStoreAccess,
  createOrganization,
  createOwnShippingTariffVersion,
  createStore,
} from '../../../helpers/factories';

const app = createApp();

const TariffSchema = z.object({
  version: z
    .object({
      id: z.string(),
      version: z.number(),
      title: z.string().nullable(),
      effectiveFrom: z.string(),
      createdAt: z.string(),
    })
    .nullable(),
  vatRate: z.string().nullable(),
  rows: z.array(
    z.object({ desi: z.number(), priceNet: z.string(), priceGross: z.string().nullable() }),
  ),
});
type Tariff = z.infer<typeof TariffSchema>;

const ProblemSchema = z.object({
  code: z.string(),
  errors: z
    .array(
      z.object({
        field: z.string(),
        code: z.string(),
        meta: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

type FixtureCell = string | number | null;

const HEADER: FixtureCell[] = [
  OWN_SHIPPING_TARIFF_LABELS.desiHeader,
  OWN_SHIPPING_TARIFF_LABELS.priceHeader,
];

interface Ctx {
  readonly token: string;
  readonly userId: string;
  readonly orgId: string;
  readonly storeId: string;
}

async function ownerCtx(platform: 'TRENDYOL' | 'HEPSIBURADA' = 'TRENDYOL'): Promise<Ctx> {
  const user = await createAuthenticatedTestUser();
  const org = await createOrganization();
  await createMembership(org.id, user.id);
  const store = await createStore(org.id, { platform });
  return { token: user.accessToken, userId: user.id, orgId: org.id, storeId: store.id };
}

/** A MEMBER or VIEWER of the org, granted the store. */
async function grantedCtx(owner: Ctx, role: 'MEMBER' | 'VIEWER'): Promise<Ctx> {
  const user = await createAuthenticatedTestUser();
  const membership = await createMembership(owner.orgId, user.id, role);
  await createMemberStoreAccess(owner.orgId, membership.id, owner.storeId);
  return { ...owner, token: user.accessToken, userId: user.id };
}

function url(ctx: Ctx, suffix = ''): string {
  return `http://local/v1/organizations/${ctx.orgId}/stores/${ctx.storeId}/own-shipping-tariff${suffix}`;
}

/** An xlsx with one sheet (the tariff sheet unless named otherwise) holding `rows`. */
function workbook(
  rows: FixtureCell[][],
  sheetName: string = OWN_SHIPPING_TARIFF_LABELS.sheetName,
): Uint8Array {
  return buildXlsxFixture([{ name: sheetName, xml: worksheetXml(rows) }]);
}

function tariffFile(...rows: FixtureCell[][]): Uint8Array {
  return workbook([HEADER, ...rows]);
}

async function getTariff(ctx: Ctx): Promise<Response> {
  return app.request(new Request(url(ctx), { headers: { Authorization: bearer(ctx.token) } }));
}

async function downloadTemplate(ctx: Ctx): Promise<Response> {
  return app.request(
    new Request(url(ctx, '/template'), { headers: { Authorization: bearer(ctx.token) } }),
  );
}

async function importFile(ctx: Ctx, file: Uint8Array, title?: string): Promise<Response> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file)]), 'tarife.xlsx');
  if (title !== undefined) form.append('title', title);
  return app.request(
    new Request(url(ctx, '/import'), {
      method: 'POST',
      headers: { Authorization: bearer(ctx.token) },
      body: form,
    }),
  );
}

async function clearTariff(ctx: Ctx): Promise<Response> {
  return app.request(
    new Request(url(ctx), { method: 'DELETE', headers: { Authorization: bearer(ctx.token) } }),
  );
}

async function renameTariff(ctx: Ctx, title: string | null): Promise<Response> {
  return app.request(
    new Request(url(ctx), {
      method: 'PATCH',
      headers: { Authorization: bearer(ctx.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    }),
  );
}

/** The body parsed with `schema`; a shape mismatch fails as an assertion. */
async function bodyOf<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
  const parsed = schema.safeParse(await res.json());
  expect(parsed.error?.issues ?? []).toEqual([]);
  if (!parsed.success) throw parsed.error;
  return parsed.data;
}

function tariffOf(res: Response): Promise<Tariff> {
  return bodyOf(res, TariffSchema);
}

function problemOf(res: Response): Promise<z.infer<typeof ProblemSchema>> {
  return bodyOf(res, ProblemSchema);
}

function rowsOf(tariff: Tariff): { desi: number; priceNet: string }[] {
  return tariff.rows.map((row) => ({ desi: row.desi, priceNet: row.priceNet }));
}

async function versionCount(ctx: Ctx): Promise<number> {
  return prisma.ownShippingTariffVersion.count({
    where: { organizationId: ctx.orgId, storeId: ctx.storeId },
  });
}

/** The Trendyol SHIPPING fee definition (VAT 20 %) in force since a past date. */
async function seedShippingVat(): Promise<void> {
  await createFeeDefinition({
    platform: 'TRENDYOL',
    feeType: 'SHIPPING',
    calculationKind: 'FIXED',
    defaultVatRate: '20.00',
    effectiveFrom: new Date(Date.UTC(2026, 0, 1)),
  });
}

beforeAll(async () => {
  await ensureDbReachable();
});

beforeEach(async () => {
  await truncateAll();
  _resetRateLimitStoreForTests();
});

describe('GET own-shipping-tariff', () => {
  it('returns the current version with net and VAT-included prices, ascending by desi', async () => {
    await seedShippingVat();
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      rows: [{ desi: 9, priceNet: '99.00' }],
    });
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 2,
      title: 'Contract 2026',
      rows: [
        { desi: 3, priceNet: '45.00' },
        { desi: 1, priceNet: '12.34' },
      ],
    });

    const res = await getTariff(ctx);

    expect(res.status).toBe(200);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 2, title: 'Contract 2026' });
    expect(body.vatRate).toBe('20');
    expect(body.rows).toEqual([
      { desi: 1, priceNet: '12.34', priceGross: '14.81' },
      { desi: 3, priceNet: '45', priceGross: '54' },
    ]);
  });

  it('returns no version and no rows for a store without a tariff', async () => {
    const ctx = await ownerCtx();

    const res = await getTariff(ctx);

    expect(res.status).toBe(200);
    expect(await tariffOf(res)).toEqual({ version: null, vatRate: null, rows: [] });
  });

  it('answers a null VAT rate and null gross prices when no SHIPPING definition covers the platform', async () => {
    await seedShippingVat();
    const ctx = await ownerCtx('HEPSIBURADA');
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      rows: [{ desi: 2, priceNet: '30.00' }],
    });

    const body = await tariffOf(await getTariff(ctx));

    expect(body.vatRate).toBeNull();
    expect(body.rows).toEqual([{ desi: 2, priceNet: '30', priceGross: null }]);
  });

  it('lets a VIEWER granted the store read the tariff and download the template', async () => {
    const owner = await ownerCtx();
    const viewer = await grantedCtx(owner, 'VIEWER');

    expect((await getTariff(viewer)).status).toBe(200);
    expect((await downloadTemplate(viewer)).status).toBe(200);
  });
});

describe('GET own-shipping-tariff/template', () => {
  it('lists desi 1..template max with the stored prices, then stored desi above the range', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      rows: [
        { desi: 2, priceNet: '45.00' },
        { desi: 750, priceNet: '300.50' },
      ],
    });

    const res = await downloadTemplate(ctx);

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(XLSX_MIME);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-disposition')).toContain(
      `${OWN_SHIPPING_TARIFF_LABELS.fileNameStem}-${ctx.storeId.slice(0, 8)}.xlsx`,
    );
    const grid = await readWorkbookGrid(Buffer.from(await res.arrayBuffer()), {
      sheet: { by: 'name', name: OWN_SHIPPING_TARIFF_LABELS.sheetName },
    });
    expect(grid[0]).toEqual(HEADER);
    expect(grid).toHaveLength(1 + OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI + 1);
    expect(grid[1]).toEqual([1, null]);
    expect(grid[2]).toEqual([2, 45]);
    expect(grid[OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI]).toEqual([
      OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI,
      null,
    ]);
    expect(grid[OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI + 1]).toEqual([750, 300.5]);
  });
});

describe('POST own-shipping-tariff/import', () => {
  it('writes a new version from the file and answers it (201), with a trimmed title', async () => {
    await seedShippingVat();
    const ctx = await ownerCtx();

    const res = await importFile(
      ctx,
      tariffFile([1, '12,50'], [2, 45], [3, null], [750, 300.5]),
      '  Summer rates  ',
    );

    expect(res.status).toBe(201);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 1, title: 'Summer rates' });
    expect(body.vatRate).toBe('20');
    expect(body.rows).toEqual([
      { desi: 1, priceNet: '12.5', priceGross: '15' },
      { desi: 2, priceNet: '45', priceGross: '54' },
      { desi: 750, priceNet: '300.5', priceGross: '360.6' },
    ]);
    const stored = await prisma.ownShippingTariffVersion.findFirst({
      where: { organizationId: ctx.orgId, storeId: ctx.storeId },
    });
    expect(stored?.createdBy).toBe(ctx.userId);
  });

  it('appends a version on every upload and stores a blank title as null', async () => {
    const ctx = await ownerCtx();
    await importFile(ctx, tariffFile([1, 10]), 'First');

    const res = await importFile(ctx, tariffFile([2, 20]), '   ');

    expect(res.status).toBe(201);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 2, title: null });
    expect(rowsOf(body)).toEqual([{ desi: 2, priceNet: '20' }]);
    expect(await versionCount(ctx)).toBe(2);
  });

  it('keeps the current title when the form has no title field, and clears it on an empty one', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      title: 'Base',
      rows: [{ desi: 1, priceNet: '10.00' }],
    });

    const untitled = await importFile(ctx, tariffFile([2, 20]));

    expect(untitled.status).toBe(201);
    const kept = await tariffOf(untitled);
    expect(kept.version).toMatchObject({ version: 2, title: 'Base' });
    expect(rowsOf(kept)).toEqual([{ desi: 2, priceNet: '20' }]);

    const emptyTitle = await importFile(ctx, tariffFile([3, 30]), '');

    expect(emptyTitle.status).toBe(201);
    expect((await tariffOf(emptyTitle)).version).toMatchObject({ version: 3, title: null });
    expect(await versionCount(ctx)).toBe(3);
  });

  it('answers the rows ascending by desi whatever the file order, untitled for a first upload', async () => {
    const ctx = await ownerCtx();

    const res = await importFile(ctx, tariffFile([5, 50], [1, 10], [3, 30]));

    expect(res.status).toBe(201);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 1, title: null });
    expect(rowsOf(body)).toEqual([
      { desi: 1, priceNet: '10' },
      { desi: 3, priceNet: '30' },
      { desi: 5, priceNet: '50' },
    ]);
  });

  it('accepts float noise in a number cell and both decimal separators', async () => {
    const ctx = await ownerCtx();

    const res = await importFile(
      ctx,
      tariffFile([1, 12.100000000000001], [2, '12,50'], [3, '12.50']),
    );

    expect(res.status).toBe(201);
    expect(rowsOf(await tariffOf(res))).toEqual([
      { desi: 1, priceNet: '12.1' },
      { desi: 2, priceNet: '12.5' },
      { desi: 3, priceNet: '12.5' },
    ]);
  });

  it('refuses invalid rows with field-level issues (422) and writes nothing', async () => {
    const ctx = await ownerCtx();

    const res = await importFile(
      ctx,
      tariffFile([2.5, 10], [3, 10], [3, 11], [1001, 10], [4, 12.105], [5, '12,50 TL'], [6, 1]),
    );

    expect(res.status).toBe(422);
    const problem = await problemOf(res);
    expect(problem.code).toBe('VALIDATION_ERROR');
    expect(problem.errors).toEqual([
      { field: 'rows.2.desi', code: 'OWN_TARIFF_DESI_INVALID', meta: { row: 2, max: 1000 } },
      { field: 'rows.4.desi', code: 'OWN_TARIFF_DESI_DUPLICATE', meta: { row: 4 } },
      { field: 'rows.5.desi', code: 'OWN_TARIFF_DESI_INVALID', meta: { row: 5, max: 1000 } },
      { field: 'rows.6.price', code: 'OWN_TARIFF_PRICE_INVALID', meta: { row: 6 } },
      { field: 'rows.7.price', code: 'OWN_TARIFF_PRICE_INVALID', meta: { row: 7 } },
    ]);
    expect(await versionCount(ctx)).toBe(0);
  });

  it.each([
    [
      'a wrong header',
      () =>
        workbook([
          [OWN_SHIPPING_TARIFF_LABELS.desiHeader, 'Price'],
          [1, 10],
        ]),
    ],
    ['another sheet name', () => workbook([HEADER, [1, 10]], 'Sheet1')],
    ['bytes that are not an xlsx', () => new Uint8Array([1, 2, 3, 4])],
  ])('refuses %s as an invalid file (422 on file) and writes nothing', async (_label, build) => {
    const ctx = await ownerCtx();

    const res = await importFile(ctx, build());

    expect(res.status).toBe(422);
    const problem = await problemOf(res);
    expect(problem.code).toBe('VALIDATION_ERROR');
    expect(problem.errors).toEqual([{ field: 'file', code: 'OWN_TARIFF_FILE_INVALID' }]);
    expect(await versionCount(ctx)).toBe(0);
  });

  it('refuses a file without a priced row as empty (422 on file)', async () => {
    const ctx = await ownerCtx();

    const res = await importFile(ctx, tariffFile([1, null], [2, null]));

    expect(res.status).toBe(422);
    expect((await problemOf(res)).errors).toEqual([
      { field: 'file', code: 'OWN_TARIFF_FILE_EMPTY' },
    ]);
    expect(await versionCount(ctx)).toBe(0);
  });

  it('round trips: the downloaded template uploaded unchanged gives the same rows in a new version', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      title: 'Base',
      rows: [
        { desi: 1, priceNet: '10.10' },
        { desi: 2, priceNet: '0.00' },
        { desi: 3, priceNet: '45.99' },
        { desi: 600, priceNet: '1250.00' },
      ],
    });
    const before = await tariffOf(await getTariff(ctx));
    const template = await downloadTemplate(ctx);

    const res = await importFile(ctx, new Uint8Array(await template.arrayBuffer()));

    expect(res.status).toBe(201);
    const after = await tariffOf(res);
    expect(after.version?.version).toBe(2);
    expect(rowsOf(after)).toEqual(rowsOf(before));
  });
});

describe('DELETE own-shipping-tariff', () => {
  it('writes an empty version keeping the title (200), then is a no-op (204)', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      title: 'Base',
      rows: [{ desi: 1, priceNet: '10.00' }],
    });

    const res = await clearTariff(ctx);

    expect(res.status).toBe(200);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 2, title: 'Base' });
    expect(body.rows).toEqual([]);

    const again = await clearTariff(ctx);
    expect(again.status).toBe(204);
    expect(await versionCount(ctx)).toBe(2);
  });

  it('is a no-op (204) for a store without a tariff', async () => {
    const ctx = await ownerCtx();

    const res = await clearTariff(ctx);

    expect(res.status).toBe(204);
    expect(await versionCount(ctx)).toBe(0);
  });
});

describe('PATCH own-shipping-tariff', () => {
  it('writes a version copying the rows under the new title, and none for the same title', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      title: 'Base',
      rows: [{ desi: 4, priceNet: '20.00' }],
    });

    const res = await renameTariff(ctx, '  Renamed  ');

    expect(res.status).toBe(200);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 2, title: 'Renamed' });
    expect(rowsOf(body)).toEqual([{ desi: 4, priceNet: '20' }]);

    const same = await renameTariff(ctx, 'Renamed');
    expect(same.status).toBe(200);
    expect((await tariffOf(same)).version?.version).toBe(2);
    expect(await versionCount(ctx)).toBe(2);
  });

  it('stores a blank or null title as null', async () => {
    const ctx = await ownerCtx();
    await createOwnShippingTariffVersion(ctx.orgId, ctx.storeId, {
      version: 1,
      title: 'Base',
      rows: [],
    });

    const blank = await renameTariff(ctx, '   ');

    expect(blank.status).toBe(200);
    expect((await tariffOf(blank)).version).toMatchObject({ version: 2, title: null });
    const nullTitle = await renameTariff(ctx, null);
    expect((await tariffOf(nullTitle)).version?.version).toBe(2);
  });

  it('creates an empty version carrying the title when the store has none', async () => {
    const ctx = await ownerCtx();

    const res = await renameTariff(ctx, 'Named');

    expect(res.status).toBe(200);
    const body = await tariffOf(res);
    expect(body.version).toMatchObject({ version: 1, title: 'Named' });
    expect(body.rows).toEqual([]);
  });

  it('refuses a title holding a control character (422)', async () => {
    const ctx = await ownerCtx();

    const res = await renameTariff(ctx, 'Bad\u0007name');

    expect(res.status).toBe(422);
    expect((await problemOf(res)).errors).toEqual([
      expect.objectContaining({ field: 'title', code: 'NAME_INVALID_CHARACTERS' }),
    ]);
  });

  it('writes nothing for a null title on a store without a tariff (200, no version)', async () => {
    const ctx = await ownerCtx();

    const res = await renameTariff(ctx, null);

    expect(res.status).toBe(200);
    expect(await tariffOf(res)).toEqual({ version: null, vatRate: null, rows: [] });
    expect(await versionCount(ctx)).toBe(0);
  });

  it('refuses a title above the name length limit (422) and writes nothing', async () => {
    const ctx = await ownerCtx();

    const res = await renameTariff(ctx, 'x'.repeat(UPLOAD_NAME_MAX_LENGTH + 1));

    expect(res.status).toBe(422);
    const problem = await problemOf(res);
    expect(problem.code).toBe('VALIDATION_ERROR');
    expect(problem.errors).toEqual([
      expect.objectContaining({ field: 'title', code: 'NAME_TOO_LONG' }),
    ]);
    expect(await versionCount(ctx)).toBe(0);
  });
});

describe('own-shipping-tariff writes need STORES_CONFIGURE', () => {
  /** A multipart body whose stream counts every read; highWaterMark 0 so nothing is pulled eagerly. */
  function trackedImport(ctx: Ctx, file: Uint8Array): { request: Request; pulls: () => number } {
    let pulls = 0;
    let sent = false;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>(
      {
        pull(controller) {
          pulls += 1;
          if (sent) {
            controller.close();
            return;
          }
          sent = true;
          controller.enqueue(new Uint8Array(file));
        },
      },
      { highWaterMark: 0 },
    );
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: {
        Authorization: bearer(ctx.token),
        'Content-Type': 'multipart/form-data; boundary=own-tariff-boundary',
      },
      body,
      duplex: 'half',
    };
    return { request: new Request(url(ctx, '/import'), init), pulls: () => pulls };
  }

  /** An import with a JSON body, which the multipart check refuses (415). */
  function jsonImport(ctx: Ctx): Request {
    return new Request(url(ctx, '/import'), {
      method: 'POST',
      headers: { Authorization: bearer(ctx.token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Probe' }),
    });
  }

  /** A small multipart import whose Content-Length declares one byte over the body limit (413). */
  function oversizeDeclaredImport(ctx: Ctx): Request {
    return new Request(url(ctx, '/import'), {
      method: 'POST',
      headers: {
        Authorization: bearer(ctx.token),
        'Content-Type': 'multipart/form-data; boundary=own-tariff-boundary',
        'Content-Length': String(WORKBOOK_UPLOAD_MAX_BYTES + MULTIPART_OVERHEAD_BYTES + 1),
      },
      body: new Uint8Array([1, 2, 3]),
    });
  }

  it('refuses a MEMBER on import with 403 before the content type and body size checks', async () => {
    const owner = await ownerCtx();
    const member = await grantedCtx(owner, 'MEMBER');

    // The owner passes the capability check, so the same requests reach the guards after it.
    const ownerJson = await app.request(jsonImport(owner));
    const ownerOversize = await app.request(oversizeDeclaredImport(owner));
    const memberJson = await app.request(jsonImport(member));
    const memberOversize = await app.request(oversizeDeclaredImport(member));

    expect(ownerJson.status).toBe(415);
    expect((await problemOf(ownerJson)).code).toBe('UNSUPPORTED_MEDIA_TYPE');
    expect(ownerOversize.status).toBe(413);
    expect((await problemOf(ownerOversize)).code).toBe('PAYLOAD_TOO_LARGE');
    expect(memberJson.status).toBe(403);
    expect((await problemOf(memberJson)).code).toBe('FORBIDDEN');
    expect(memberOversize.status).toBe(403);
    expect((await problemOf(memberOversize)).code).toBe('FORBIDDEN');
    expect(await versionCount(owner)).toBe(0);
  });

  it('refuses a MEMBER on import with 403 before the body is read, writing nothing', async () => {
    const owner = await ownerCtx();
    const member = await grantedCtx(owner, 'MEMBER');
    const { request, pulls } = trackedImport(member, tariffFile([1, 10]));

    const res = await app.request(request);

    expect(res.status).toBe(403);
    expect((await problemOf(res)).code).toBe('FORBIDDEN');
    expect(pulls()).toBe(0);
    expect(await versionCount(owner)).toBe(0);
  });

  it('refuses a MEMBER on DELETE and PATCH with 403, writing nothing', async () => {
    const owner = await ownerCtx();
    await createOwnShippingTariffVersion(owner.orgId, owner.storeId, {
      version: 1,
      rows: [{ desi: 1, priceNet: '10.00' }],
    });
    const member = await grantedCtx(owner, 'MEMBER');

    const cleared = await clearTariff(member);
    // An invalid title still answers 403: the capability is checked before the body.
    const renamed = await renameTariff(member, 'Bad\u0007name');

    expect(cleared.status).toBe(403);
    expect(renamed.status).toBe(403);
    expect(await versionCount(owner)).toBe(1);
  });
});

describe('own-shipping-tariff clear and rename rate limit', () => {
  it('answers 429 to both writes beyond one shared per-minute bucket, before the capability check', async () => {
    const owner = await ownerCtx();
    const member = await grantedCtx(owner, 'MEMBER');

    // Cheap requests that still count: the MEMBER lacks STORES_CONFIGURE, so each one is a
    // 403 from the store access check that runs after the limiter. Clears and renames
    // alternate, so the limit is reached only if both routes draw from the same bucket.
    for (let i = 0; i < RATE_LIMITS.OWN_TARIFF_WRITE.max; i += 1) {
      const allowed = i % 2 === 0 ? await clearTariff(member) : await renameTariff(member, 'Probe');
      expect(allowed.status).toBe(403);
    }

    const cleared = await clearTariff(member);
    const renamed = await renameTariff(member, 'Probe');

    // A 429, not a 403: the limiter runs before store access.
    expect(cleared.status).toBe(429);
    expect((await problemOf(cleared)).code).toBe('RATE_LIMITED');
    expect(renamed.status).toBe(429);
    expect((await problemOf(renamed)).code).toBe('RATE_LIMITED');
    expect(await versionCount(owner)).toBe(0);
  });
});
