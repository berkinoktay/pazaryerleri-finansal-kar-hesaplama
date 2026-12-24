// An extra expense profile says how it is charged: for every unit sold, or once
// per order. A purchase cost is always per unit, and so is a quick amount, which
// is a purchase cost by its scope.
//
// This file pins what the database itself enforces: the column default, and the
// two CHECKs from supabase/sql/check-constraints.sql on the profile and on its
// versions. Writes under test go through a raw pg client so the assertions read
// the SQLSTATE and the constraint name. Runs against the isolated test DB:
// vitest.config.ts remaps DATABASE_URL before this file loads. The test creates
// its own org rows and deletes them afterwards.

import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';

const PROFILE_CHECK = 'cost_profiles_charge_basis_check';
const VERSION_CHECK = 'cost_profile_versions_charge_basis_check';

const CHECK_VIOLATION = '23514';

const client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });

type ProfileType = 'COGS' | 'OTHER';
type ChargeBasis = 'PER_UNIT' | 'PER_ORDER';

interface StoreFixture {
  readonly organizationId: string;
  readonly storeId: string;
}

interface ProfileRow {
  readonly type: ProfileType;
  readonly scope?: 'SHARED' | 'LISTING_OWN';
  readonly chargeBasis: ChargeBasis;
}

interface VersionRow {
  readonly version: number;
  readonly type: ProfileType;
  readonly chargeBasis: ChargeBasis;
}

interface Refusal {
  readonly code: string | undefined;
  readonly constraint: string | undefined;
}

/** The Postgres error a write was refused with; null when the write succeeded. */
async function refusalOf(work: () => Promise<unknown>): Promise<Refusal | null> {
  try {
    await work();
    return null;
  } catch (err) {
    if (err instanceof pg.DatabaseError) return { code: err.code, constraint: err.constraint };
    throw err;
  }
}

/** Inserts a profile and returns its id. A quick amount (LISTING_OWN) has no name. */
async function insertProfile(fixture: StoreFixture, row: ProfileRow): Promise<string> {
  const id = randomUUID();
  const scope = row.scope ?? 'SHARED';
  await client.query(
    `INSERT INTO cost_profiles
       (id, organization_id, store_id, name, type, scope, charge_basis, updated_at)
     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::"CostProfileType", $6::"CostProfileScope",
             $7::"CostChargeBasis", now())`,
    [
      id,
      fixture.organizationId,
      fixture.storeId,
      scope === 'SHARED' ? `Profile ${id.slice(0, 8)}` : null,
      row.type,
      scope,
      row.chargeBasis,
    ],
  );
  return id;
}

async function insertVersion(
  fixture: StoreFixture,
  profileId: string,
  row: VersionRow,
): Promise<void> {
  await client.query(
    `INSERT INTO cost_profile_versions
       (id, profile_id, organization_id, version, type, vat_rate, changed_fields, charge_basis)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3, $4::"CostProfileType", 20, '{}',
             $5::"CostChargeBasis")`,
    [profileId, fixture.organizationId, row.version, row.type, row.chargeBasis],
  );
}

async function setProfileBasis(
  fixture: StoreFixture,
  profileId: string,
  chargeBasis: ChargeBasis,
): Promise<void> {
  const result = await client.query(
    `UPDATE cost_profiles SET charge_basis = $3::"CostChargeBasis", updated_at = now()
      WHERE organization_id = $1::uuid AND id = $2::uuid`,
    [fixture.organizationId, profileId, chargeBasis],
  );
  if (result.rowCount !== 1) throw new Error(`expected one profile row, got ${result.rowCount}`);
}

async function setProfileType(
  fixture: StoreFixture,
  profileId: string,
  type: ProfileType,
): Promise<void> {
  const result = await client.query(
    `UPDATE cost_profiles SET type = $3::"CostProfileType", updated_at = now()
      WHERE organization_id = $1::uuid AND id = $2::uuid`,
    [fixture.organizationId, profileId, type],
  );
  if (result.rowCount !== 1) throw new Error(`expected one profile row, got ${result.rowCount}`);
}

const createdOrgIds: string[] = [];

async function seedStore(): Promise<StoreFixture> {
  const suffix = randomUUID().slice(0, 8);
  const org = await prisma.organization.create({
    data: { name: `Charge Basis Org ${suffix}`, slug: `charge-basis-${suffix}` },
  });
  createdOrgIds.push(org.id);
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Charge Basis Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: randomUUID(),
      credentials: 'test-blob',
    },
  });
  return { organizationId: org.id, storeId: store.id };
}

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  // Org delete cascades to its stores, profiles and versions.
  for (const orgId of createdOrgIds) {
    await prisma.organization.deleteMany({ where: { id: orgId } });
  }
  await client.end();
});

describe('cost charge basis', () => {
  let fixture: StoreFixture;

  beforeEach(async () => {
    fixture = await seedStore();
  });

  it('a profile and a version written without a basis are PER_UNIT', async () => {
    const profile = await prisma.costProfile.create({
      data: {
        organizationId: fixture.organizationId,
        storeId: fixture.storeId,
        name: 'Gift card',
        type: 'OTHER',
      },
    });
    const version = await prisma.costProfileVersion.create({
      data: {
        organizationId: fixture.organizationId,
        profileId: profile.id,
        version: 1,
        name: profile.name,
        type: profile.type,
        vatRate: '20',
        changedFields: [],
      },
    });

    expect(profile.chargeBasis).toBe('PER_UNIT');
    expect(version.chargeBasis).toBe('PER_UNIT');
  });

  it('an OTHER profile and an OTHER version accept PER_ORDER', async () => {
    const profileId = await insertProfile(fixture, { type: 'OTHER', chargeBasis: 'PER_ORDER' });
    await insertVersion(fixture, profileId, {
      version: 1,
      type: 'OTHER',
      chargeBasis: 'PER_ORDER',
    });

    const stored = await prisma.costProfile.findFirstOrThrow({
      where: { id: profileId, organizationId: fixture.organizationId },
      select: { chargeBasis: true, versions: { select: { chargeBasis: true } } },
    });
    expect(stored).toEqual({
      chargeBasis: 'PER_ORDER',
      versions: [{ chargeBasis: 'PER_ORDER' }],
    });
  });

  it('a COGS profile with PER_ORDER is refused on insert', async () => {
    const refusal = await refusalOf(() =>
      insertProfile(fixture, { type: 'COGS', chargeBasis: 'PER_ORDER' }),
    );

    expect(refusal).toEqual({ code: CHECK_VIOLATION, constraint: PROFILE_CHECK });
  });

  it('a COGS profile with PER_ORDER is refused on update, from either column', async () => {
    const purchaseId = await insertProfile(fixture, { type: 'COGS', chargeBasis: 'PER_UNIT' });
    const basisRefusal = await refusalOf(() => setProfileBasis(fixture, purchaseId, 'PER_ORDER'));
    expect(basisRefusal).toEqual({ code: CHECK_VIOLATION, constraint: PROFILE_CHECK });

    const expenseId = await insertProfile(fixture, { type: 'OTHER', chargeBasis: 'PER_ORDER' });
    const typeRefusal = await refusalOf(() => setProfileType(fixture, expenseId, 'COGS'));
    expect(typeRefusal).toEqual({ code: CHECK_VIOLATION, constraint: PROFILE_CHECK });
  });

  it('a COGS version with PER_ORDER is refused', async () => {
    const profileId = await insertProfile(fixture, { type: 'COGS', chargeBasis: 'PER_UNIT' });
    // The same version row is accepted per unit, so the refusal below is about the basis.
    await insertVersion(fixture, profileId, { version: 1, type: 'COGS', chargeBasis: 'PER_UNIT' });

    const refusal = await refusalOf(() =>
      insertVersion(fixture, profileId, { version: 2, type: 'COGS', chargeBasis: 'PER_ORDER' }),
    );

    expect(refusal).toEqual({ code: CHECK_VIOLATION, constraint: VERSION_CHECK });
  });

  it('a LISTING_OWN profile with PER_ORDER is refused', async () => {
    // The same quick amount is accepted per unit, so the refusal below is about the basis.
    await insertProfile(fixture, { type: 'COGS', scope: 'LISTING_OWN', chargeBasis: 'PER_UNIT' });

    const refusal = await refusalOf(() =>
      insertProfile(fixture, { type: 'COGS', scope: 'LISTING_OWN', chargeBasis: 'PER_ORDER' }),
    );

    expect(refusal).toEqual({ code: CHECK_VIOLATION, constraint: PROFILE_CHECK });
  });
});
