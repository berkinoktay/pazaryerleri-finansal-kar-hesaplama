// A cost link carries a quantity, and a quantity change is history: the link row
// is updated in place, its closed period goes to cost_link_removals and
// attached_at moves to the same instant, so the cost of any past business day
// can still be rebuilt.
//
// This file pins what the database itself enforces: the CHECKs from
// supabase/sql/check-constraints.sql, and the delete trigger, the quantity
// trigger and the purchase-source guard from supabase/sql/triggers.sql. Writes go
// through a raw pg client so the assertions read the SQLSTATE and the constraint
// name, and stamps are compared as text (a JS Date would hide a microsecond
// difference). Runs against the isolated test DB: vitest.config.ts remaps
// DATABASE_URL before this file loads. The test creates its own org rows and
// deletes them afterwards.

import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';

const LINK_QUANTITY_CHECK = 'product_variant_cost_profiles_quantity_positive_check';
const REMOVAL_QUANTITY_CHECK = 'cost_link_removals_quantity_positive_check';
const GUARD_MESSAGE = 'only a shared purchase cost link takes a quantity other than 1';

const CHECK_VIOLATION = '23514';
const NOT_NULL_VIOLATION = '23502';

/**
 * now() rounds down to the millisecond in about half of all transactions, and only
 * such a transaction exposes a stamp kept in microseconds.
 */
const SAME_TRANSACTION_ROUNDS = 25;

const PAST_ATTACHED_AT = '2026-01-05 09:30:00.123';

const client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });

interface LinkFixture {
  readonly organizationId: string;
  readonly variantId: string;
  /** A SHARED COGS profile: the only kind whose link takes a quantity. */
  readonly purchaseProfileId: string;
  /** A SHARED OTHER profile (an extra expense). */
  readonly expenseProfileId: string;
}

interface StoredLink {
  readonly quantity: number;
  readonly attached_at: string;
}

interface StoredRemoval extends StoredLink {
  readonly product_variant_id: string;
  readonly profile_id: string;
  readonly detached_at: string;
  readonly is_ordered: boolean;
}

interface Refusal {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
  readonly message: string;
}

/** The Postgres error a write was refused with; null when the write succeeded. */
async function refusalOf(work: () => Promise<unknown>): Promise<Refusal | null> {
  try {
    await work();
    return null;
  } catch (err) {
    if (err instanceof pg.DatabaseError) {
      return { code: err.code, constraint: err.constraint, message: err.message };
    }
    throw err;
  }
}

async function inTransaction<T>(work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  try {
    const result = await work();
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }
}

/** The open transaction's start instant as a stamp column stores it. */
async function transactionStamp(): Promise<string> {
  const { rows } = await client.query<{ stamp: string }>(
    `SELECT timezone('utc', now())::timestamp(3)::text AS stamp`,
  );
  const row = rows[0];
  if (row === undefined) throw new Error('could not read the transaction instant');
  return row.stamp;
}

async function insertLink(
  fixture: LinkFixture,
  profileId: string,
  options: { readonly quantity?: number; readonly attachedAt?: string } = {},
): Promise<void> {
  await client.query(
    `INSERT INTO product_variant_cost_profiles
       (id, organization_id, product_variant_id, profile_id, quantity, attached_at)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4,
             COALESCE($5::timestamp(3), timezone('utc', now())))`,
    [
      fixture.organizationId,
      fixture.variantId,
      profileId,
      options.quantity ?? 1,
      options.attachedAt ?? null,
    ],
  );
}

async function setQuantity(
  fixture: LinkFixture,
  profileId: string,
  quantity: number,
): Promise<void> {
  const result = await client.query(
    `UPDATE product_variant_cost_profiles SET quantity = $4
      WHERE organization_id = $1::uuid AND product_variant_id = $2::uuid AND profile_id = $3::uuid`,
    [fixture.organizationId, fixture.variantId, profileId, quantity],
  );
  if (result.rowCount !== 1) throw new Error(`expected one link row, got ${result.rowCount}`);
}

async function deleteLinks(fixture: LinkFixture): Promise<void> {
  await client.query(
    `DELETE FROM product_variant_cost_profiles
      WHERE organization_id = $1::uuid AND product_variant_id = $2::uuid`,
    [fixture.organizationId, fixture.variantId],
  );
}

async function clearRemovals(fixture: LinkFixture): Promise<void> {
  await client.query('DELETE FROM cost_link_removals WHERE organization_id = $1::uuid', [
    fixture.organizationId,
  ]);
}

async function readLink(fixture: LinkFixture, profileId: string): Promise<StoredLink | null> {
  const { rows } = await client.query<StoredLink>(
    `SELECT quantity, attached_at::text AS attached_at
       FROM product_variant_cost_profiles
      WHERE organization_id = $1::uuid AND product_variant_id = $2::uuid AND profile_id = $3::uuid`,
    [fixture.organizationId, fixture.variantId, profileId],
  );
  return rows[0] ?? null;
}

async function readRemovals(fixture: LinkFixture): Promise<StoredRemoval[]> {
  const { rows } = await client.query<StoredRemoval>(
    `SELECT product_variant_id, profile_id, quantity,
            attached_at::text AS attached_at, detached_at::text AS detached_at,
            attached_at < detached_at AS is_ordered
       FROM cost_link_removals
      WHERE organization_id = $1::uuid
      ORDER BY id`,
    [fixture.organizationId],
  );
  return rows;
}

const createdOrgIds: string[] = [];

async function seedFixture(): Promise<LinkFixture> {
  const suffix = randomUUID().slice(0, 8);
  const org = await prisma.organization.create({
    data: { name: `Link Quantity Org ${suffix}`, slug: `link-quantity-${suffix}` },
  });
  createdOrgIds.push(org.id);
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Link Quantity Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: randomUUID(),
      credentials: 'test-blob',
    },
  });
  const product = await prisma.product.create({
    data: {
      organizationId: org.id,
      storeId: store.id,
      platformContentId: 1n,
      productMainId: `main-${suffix}`,
      title: 'Link Quantity Product',
    },
  });
  const variant = await prisma.productVariant.create({
    data: {
      organizationId: org.id,
      storeId: store.id,
      productId: product.id,
      platformVariantId: 1n,
      barcode: `barcode-${suffix}`,
      stockCode: `stock-${suffix}`,
      salePrice: '100.00',
      listPrice: '120.00',
    },
  });
  const purchaseProfile = await prisma.costProfile.create({
    data: { organizationId: org.id, storeId: store.id, name: 'Purchase', type: 'COGS' },
  });
  const expenseProfile = await prisma.costProfile.create({
    data: { organizationId: org.id, storeId: store.id, name: 'Expense', type: 'OTHER' },
  });
  return {
    organizationId: org.id,
    variantId: variant.id,
    purchaseProfileId: purchaseProfile.id,
    expenseProfileId: expenseProfile.id,
  };
}

/** The variant's own (quick amount) profile. */
async function seedOwnProfile(fixture: LinkFixture): Promise<string> {
  const variant = await prisma.productVariant.findFirstOrThrow({
    where: { id: fixture.variantId, organizationId: fixture.organizationId },
    select: { storeId: true },
  });
  const profile = await prisma.costProfile.create({
    data: {
      organizationId: fixture.organizationId,
      storeId: variant.storeId,
      scope: 'LISTING_OWN',
      ownerVariantId: fixture.variantId,
      type: 'COGS',
    },
  });
  return profile.id;
}

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  // Org delete cascades to its stores, products, variants, profiles, links and removals.
  for (const orgId of createdOrgIds) {
    await prisma.organization.deleteMany({ where: { id: orgId } });
  }
  await client.end();
});

describe('cost link quantity', () => {
  let fixture: LinkFixture;

  beforeEach(async () => {
    fixture = await seedFixture();
  });

  describe('columns', () => {
    it('a link written without a quantity has quantity 1', async () => {
      await client.query(
        `INSERT INTO product_variant_cost_profiles (id, organization_id, product_variant_id, profile_id)
         VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid)`,
        [fixture.organizationId, fixture.variantId, fixture.purchaseProfileId],
      );

      expect((await readLink(fixture, fixture.purchaseProfileId))?.quantity).toBe(1);
    });

    it.each([0, -1])('quantity %i is refused on the link', async (quantity) => {
      const onInsert = await refusalOf(() =>
        insertLink(fixture, fixture.purchaseProfileId, { quantity }),
      );
      expect(onInsert).toMatchObject({ code: CHECK_VIOLATION, constraint: LINK_QUANTITY_CHECK });

      await insertLink(fixture, fixture.purchaseProfileId);
      const onUpdate = await refusalOf(() =>
        setQuantity(fixture, fixture.purchaseProfileId, quantity),
      );
      expect(onUpdate).toMatchObject({ code: CHECK_VIOLATION, constraint: LINK_QUANTITY_CHECK });
    });

    it('quantity 0 is refused on the removal log', async () => {
      const refusal = await refusalOf(() =>
        client.query(
          `INSERT INTO cost_link_removals
             (organization_id, product_variant_id, profile_id, attached_at, detached_at, quantity)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamp, timezone('utc', now()), 0)`,
          [fixture.organizationId, fixture.variantId, fixture.purchaseProfileId, PAST_ATTACHED_AT],
        ),
      );

      expect(refusal).toMatchObject({ code: CHECK_VIOLATION, constraint: REMOVAL_QUANTITY_CHECK });
    });

    it('a removal row without a quantity is refused', async () => {
      const refusal = await refusalOf(() =>
        client.query(
          `INSERT INTO cost_link_removals
             (organization_id, product_variant_id, profile_id, attached_at, detached_at)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::timestamp, timezone('utc', now()))`,
          [fixture.organizationId, fixture.variantId, fixture.purchaseProfileId, PAST_ATTACHED_AT],
        ),
      );

      expect(refusal?.code).toBe(NOT_NULL_VIOLATION);
      expect(refusal?.message).toContain('"quantity"');
    });
  });

  it('deleting a link with quantity 3 logs quantity 3', async () => {
    await insertLink(fixture, fixture.purchaseProfileId, {
      quantity: 3,
      attachedAt: PAST_ATTACHED_AT,
    });

    const stamp = await inTransaction(async () => {
      await deleteLinks(fixture);
      return transactionStamp();
    });

    expect(await readRemovals(fixture)).toEqual([
      {
        product_variant_id: fixture.variantId,
        profile_id: fixture.purchaseProfileId,
        quantity: 3,
        attached_at: PAST_ATTACHED_AT,
        detached_at: stamp,
        is_ordered: true,
      },
    ]);
  });

  describe('trg_log_cost_link_quantity_change', () => {
    it('an update 1 to 10 logs the closed period and moves attached_at to its end', async () => {
      await insertLink(fixture, fixture.purchaseProfileId, { attachedAt: PAST_ATTACHED_AT });

      const stamp = await inTransaction(async () => {
        // The stamp is a UTC wall clock whatever the session time zone is.
        await client.query(`SET LOCAL TIME ZONE 'Europe/Istanbul'`);
        await setQuantity(fixture, fixture.purchaseProfileId, 10);
        return transactionStamp();
      });

      expect(await readRemovals(fixture)).toEqual([
        {
          product_variant_id: fixture.variantId,
          profile_id: fixture.purchaseProfileId,
          quantity: 1,
          attached_at: PAST_ATTACHED_AT,
          detached_at: stamp,
          is_ordered: true,
        },
      ]);
      expect(await readLink(fixture, fixture.purchaseProfileId)).toEqual({
        quantity: 10,
        attached_at: stamp,
      });
    });

    it('an update to the same value logs nothing and keeps attached_at', async () => {
      await insertLink(fixture, fixture.purchaseProfileId, {
        quantity: 10,
        attachedAt: PAST_ATTACHED_AT,
      });

      await setQuantity(fixture, fixture.purchaseProfileId, 10);

      expect(await readRemovals(fixture)).toEqual([]);
      expect(await readLink(fixture, fixture.purchaseProfileId)).toEqual({
        quantity: 10,
        attached_at: PAST_ATTACHED_AT,
      });
    });

    it('an update of another column logs nothing', async () => {
      await insertLink(fixture, fixture.purchaseProfileId, {
        quantity: 10,
        attachedAt: PAST_ATTACHED_AT,
      });

      await client.query(
        `UPDATE product_variant_cost_profiles SET attached_by = gen_random_uuid()
          WHERE organization_id = $1::uuid AND product_variant_id = $2::uuid`,
        [fixture.organizationId, fixture.variantId],
      );

      expect(await readRemovals(fixture)).toEqual([]);
      expect(await readLink(fixture, fixture.purchaseProfileId)).toEqual({
        quantity: 10,
        attached_at: PAST_ATTACHED_AT,
      });
    });

    it('two updates in one transaction log one row and end on the last value', async () => {
      for (let round = 1; round <= SAME_TRANSACTION_ROUNDS; round += 1) {
        await insertLink(fixture, fixture.purchaseProfileId, { attachedAt: PAST_ATTACHED_AT });

        const stamp = await inTransaction(async () => {
          await setQuantity(fixture, fixture.purchaseProfileId, 10);
          await setQuantity(fixture, fixture.purchaseProfileId, 12);
          return transactionStamp();
        });

        expect(await readRemovals(fixture), `round ${round}`).toEqual([
          {
            product_variant_id: fixture.variantId,
            profile_id: fixture.purchaseProfileId,
            quantity: 1,
            attached_at: PAST_ATTACHED_AT,
            detached_at: stamp,
            is_ordered: true,
          },
        ]);
        expect(await readLink(fixture, fixture.purchaseProfileId), `round ${round}`).toEqual({
          quantity: 12,
          attached_at: stamp,
        });

        await deleteLinks(fixture);
        await clearRemovals(fixture);
      }
    });

    it('a link inserted and edited in one transaction logs nothing', async () => {
      for (let round = 1; round <= SAME_TRANSACTION_ROUNDS; round += 1) {
        const stamp = await inTransaction(async () => {
          await insertLink(fixture, fixture.purchaseProfileId);
          await setQuantity(fixture, fixture.purchaseProfileId, 10);
          return transactionStamp();
        });

        expect(await readRemovals(fixture), `round ${round}`).toEqual([]);
        expect(await readLink(fixture, fixture.purchaseProfileId), `round ${round}`).toEqual({
          quantity: 10,
          attached_at: stamp,
        });

        await deleteLinks(fixture);
        await clearRemovals(fixture);
      }
    });

    it('a link attached after the transaction started logs nothing and keeps attached_at', async () => {
      // The writer of an edit can have started before the link it edits was attached.
      const { rows } = await client.query<{ later: string }>(
        `SELECT (timezone('utc', now()) + interval '1 hour')::timestamp(3)::text AS later`,
      );
      const later = rows[0]?.later;
      if (later === undefined) throw new Error('could not read the later instant');
      await insertLink(fixture, fixture.purchaseProfileId, { attachedAt: later });

      await setQuantity(fixture, fixture.purchaseProfileId, 10);

      expect(await readRemovals(fixture)).toEqual([]);
      expect(await readLink(fixture, fixture.purchaseProfileId)).toEqual({
        quantity: 10,
        attached_at: later,
      });
    });
  });

  describe('trg_guard_cost_link_purchase_source', () => {
    it('quantity 2 on a SHARED COGS link is accepted', async () => {
      await insertLink(fixture, fixture.purchaseProfileId, { quantity: 2 });

      expect((await readLink(fixture, fixture.purchaseProfileId))?.quantity).toBe(2);
    });

    it('quantity 2 is refused on an extra expense link, on insert and on update', async () => {
      const onInsert = await refusalOf(() =>
        insertLink(fixture, fixture.expenseProfileId, { quantity: 2 }),
      );
      expect(onInsert).toMatchObject({ code: CHECK_VIOLATION, message: GUARD_MESSAGE });

      await insertLink(fixture, fixture.expenseProfileId, { attachedAt: PAST_ATTACHED_AT });
      const onUpdate = await refusalOf(() => setQuantity(fixture, fixture.expenseProfileId, 2));
      expect(onUpdate).toMatchObject({ code: CHECK_VIOLATION, message: GUARD_MESSAGE });
      expect(await readLink(fixture, fixture.expenseProfileId)).toEqual({
        quantity: 1,
        attached_at: PAST_ATTACHED_AT,
      });
      expect(await readRemovals(fixture)).toEqual([]);
    });

    it('quantity 2 is refused on a quick amount link, on insert and on update', async () => {
      const ownProfileId = await seedOwnProfile(fixture);

      const onInsert = await refusalOf(() => insertLink(fixture, ownProfileId, { quantity: 2 }));
      expect(onInsert).toMatchObject({ code: CHECK_VIOLATION, message: GUARD_MESSAGE });

      await insertLink(fixture, ownProfileId, { attachedAt: PAST_ATTACHED_AT });
      const onUpdate = await refusalOf(() => setQuantity(fixture, ownProfileId, 2));
      expect(onUpdate).toMatchObject({ code: CHECK_VIOLATION, message: GUARD_MESSAGE });
      expect(await readLink(fixture, ownProfileId)).toEqual({
        quantity: 1,
        attached_at: PAST_ATTACHED_AT,
      });
      expect(await readRemovals(fixture)).toEqual([]);
    });
  });
});
