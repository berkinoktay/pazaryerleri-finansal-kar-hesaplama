import { prisma } from '@pazarsync/db';
import { Platform, StoreEnvironment, StoreStatus } from '@pazarsync/db/enums';
import { syncLog, type LogContext } from '@pazarsync/sync-core';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';

import {
  WEBHOOK_SILENCE_WINDOW_MS,
  processWebhookSilenceCheck,
} from '../../src/handlers/webhook-silence-check';
import { ensureDbReachable, truncateAll } from '../../../../apps/api/tests/helpers/db';
import {
  createBufferEntry,
  createOrder,
  createOrganization,
  createStore,
  createWebhookEvent,
  type CreateStoreOverrides,
} from '../../../../apps/api/tests/helpers/factories';

const HOUR_MS = 60 * 60_000;
const SILENT_EVENT = 'webhook.realtime-silent';
const STORE_ERROR_EVENT = 'webhook.silence-check-store-error';
const GATE_ENV = 'WEBHOOK_REGISTER_PRODUCTION_STORES';

// Every offset below is in hours before the check's clock and derived from the
// handler's own window, so the suite follows the window if it ever changes.
const WINDOW_HOURS = WEBHOOK_SILENCE_WINDOW_MS / HOUR_MS;
/** Inside the silence window. */
const INSIDE_WINDOW_H = WINDOW_HOURS / 2;
/** Just outside the silence window (also: a webhook old enough to be judged). */
const OUTSIDE_WINDOW_H = WINDOW_HOURS + 1;

/** Instant `hours` before `base` (all fixtures are relative to the test's own clock). */
function hoursBefore(base: number, hours: number): Date {
  return new Date(base - hours * HOUR_MS);
}

interface WebhookStoreSeed {
  webhookId?: string | null;
  webhookSecret?: string | null;
  webhookActiveAt?: Date | null;
  store?: CreateStoreOverrides;
}

/**
 * A store that this deployment holds a webhook for (TRENDYOL, ACTIVE, PRODUCTION
 * unless `store` overrides it). The factory does not expose the webhook markers,
 * so they are written with a follow-up update (same as the reconcile suite's
 * seedTrendyolStore).
 */
async function seedWebhookStore(
  organizationId: string,
  over: WebhookStoreSeed = {},
): Promise<{ id: string }> {
  const store = await createStore(organizationId, over.store);
  return prisma.store.update({
    where: { id: store.id },
    data: {
      webhookId: over.webhookId === undefined ? `wh-${store.id.slice(0, 8)}` : over.webhookId,
      webhookSecret:
        over.webhookSecret === undefined ? 'test-encrypted-webhook-secret' : over.webhookSecret,
      webhookActiveAt: over.webhookActiveAt === undefined ? null : over.webhookActiveAt,
    },
    select: { id: true },
  });
}

/** `count` orders placed at `orderDate` (their `created_at` stays the insert time). */
async function seedOrdersPlacedAt(
  organizationId: string,
  storeId: string,
  count: number,
  orderDate: Date,
): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await createOrder(organizationId, storeId, { orderDate });
  }
}

/**
 * One webhook event whose `received_at` is pulled to `receivedAt`, optionally for
 * a given `platformOrderId` (the shipment package id the buffer row shares).
 */
async function seedEventReceivedAt(
  organizationId: string,
  storeId: string,
  receivedAt: Date,
  platformOrderId?: string,
): Promise<void> {
  const event = await createWebhookEvent(organizationId, storeId, { platformOrderId });
  await prisma.webhookEvent.update({ where: { id: event.id }, data: { receivedAt } });
}

interface BufferRowSeed {
  /** When the row was written (pulled onto `created_at`). */
  createdAt: Date;
  /**
   * The raw `mapped_order.orderDate` (an ISO string on real rows, the instant the
   * order was placed); null leaves the key out of the JSON.
   */
  mappedOrderDate: string | null;
  /** The shipment package id the row shares with webhook events. */
  platformOrderId?: string;
}

/** One live-performance buffer row (see BufferRowSeed). */
async function seedBufferRow(
  organizationId: string,
  storeId: string,
  seed: BufferRowSeed,
): Promise<void> {
  const mappedOrder =
    seed.mappedOrderDate === null ? { lines: [] } : { lines: [], orderDate: seed.mappedOrderDate };
  const entry = await createBufferEntry(organizationId, storeId, {
    platformOrderId: seed.platformOrderId,
    mappedOrder,
  });
  await prisma.livePerformanceBuffer.update({
    where: { id: entry.id },
    data: { createdAt: seed.createdAt },
  });
}

/** The API's 401 self-heal: only the webhook secret is cleared, the webhook id stays. */
async function clearWebhookSecret(storeId: string): Promise<void> {
  await prisma.store.update({ where: { id: storeId }, data: { webhookSecret: null } });
}

/** The reconciler's rotation after a self-heal: a fresh secret, webhookActiveAt re-stamped. */
async function rotateWebhookSecretAt(storeId: string, at: Date): Promise<void> {
  await prisma.store.update({
    where: { id: storeId },
    data: { webhookSecret: 'test-encrypted-webhook-secret-rotated', webhookActiveAt: at },
  });
}

/** A re-registration (reconciler or API) moving `webhookActiveAt` to `at`. */
async function reRegisterWebhookAt(storeId: string, at: Date): Promise<void> {
  await prisma.store.update({ where: { id: storeId }, data: { webhookActiveAt: at } });
}

/** The context objects of every call to `spy` for one event name. */
function callsFor(spy: MockInstance<typeof syncLog.warn>, event: string): LogContext[] {
  return spy.mock.calls.filter((call) => call[0] === event).map((call) => call[1] ?? {});
}

/** A store the candidate filter must leave out although it looks silent. */
interface ExcludedStoreCase {
  name: string;
  webhookId?: string | null;
  webhookSecret?: string | null;
  store?: CreateStoreOverrides;
}

const EXCLUDED_STORE_CASES: ExcludedStoreCase[] = [
  { name: 'a store without a webhook id', webhookId: null },
  // Still a candidate (its hold is kept), but not judged while the secret is gone.
  { name: 'a store with a webhook id but no webhook secret', webhookSecret: null },
  { name: 'a DISABLED store', store: { status: StoreStatus.DISABLED } },
  { name: 'a CONNECTION_ERROR store', store: { status: StoreStatus.CONNECTION_ERROR } },
  { name: 'a HEPSIBURADA store', store: { platform: Platform.HEPSIBURADA } },
];

describe('processWebhookSilenceCheck', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    // The handler's hold and fire-once maps live at module level and survive
    // across tests. Every test seeds fresh stores (new UUIDs), so no earlier entry
    // can collide, and each tick forgets stores that are no longer candidates.
    await truncateAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Undo per-test vi.stubEnv calls (the production-store gate test); the flag
    // falls back to the vitest.config.ts test.env base.
    vi.unstubAllEnvs();
  });

  it('warns once when a webhook store only gets orders through the hourly poll', async () => {
    const base = Date.now();
    const registeredAt = hoursBefore(base, OUTSIDE_WINDOW_H);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, { webhookActiveAt: registeredAt });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      syncType: 'webhook-silence-check',
      storeId: store.id,
      environment: StoreEnvironment.PRODUCTION,
      webhookId: `wh-${store.id.slice(0, 8)}`,
      windowHours: WINDOW_HOURS,
      ordersInWindow: 2,
      lastEventAt: null,
      heldSince: registeredAt.toISOString(),
      webhookActiveAt: registeredAt.toISOString(),
    });

    // Fire-once: a second check on the same silent store stays quiet.
    await processWebhookSilenceCheck(new Date(base));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);
  });

  it('stays quiet when a webhook event arrived inside the window', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    await seedEventReceivedAt(org.id, store.id, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
  });

  it('counts orders by when they were placed, not when a buffer graduation inserted them', async () => {
    // A quiet evening on a healthy store: the last delivery was before the window
    // and no order was placed inside it. The day-end flush (or a cost entry) then
    // graduates an older buffered order into `orders`, stamping created_at = now.
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 3),
    });
    const lastEventAt = hoursBefore(base, OUTSIDE_WINDOW_H);
    await seedEventReceivedAt(org.id, store.id, lastEventAt);
    const graduatedAt = hoursBefore(base, INSIDE_WINDOW_H);
    const graduated = await createOrder(org.id, store.id, {
      orderDate: hoursBefore(base, OUTSIDE_WINDOW_H + 3),
      promotedFromBufferAt: graduatedAt,
    });
    await prisma.order.update({ where: { id: graduated.id }, data: { createdAt: graduatedAt } });
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    // An order actually placed inside the window does count (and only that one).
    await seedOrdersPlacedAt(org.id, store.id, 1, hoursBefore(base, INSIDE_WINDOW_H));
    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 1,
      lastEventAt: lastEventAt.toISOString(),
    });
  });

  it('re-arms after events come back and warns again on a later silent window', async () => {
    // Timeline in hours before `base` (W = the silence window):
    //   webhook active 2W+8 | first check W+4, its window [2W+4, W+4)
    //   phase-1 orders W+5 and event W+4.5 (both inside window 1, outside window 2)
    //   phase-3 orders W/2 (seeded after the healthy check) | second silent check 0
    const base = Date.now();
    const firstCheckAt = hoursBefore(base, WINDOW_HOURS + 4);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 2 + 8),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, WINDOW_HOURS + 5));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(firstCheckAt);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    // Events are back inside window 1: healthy, the fire-once entry is cleared.
    const eventAt = hoursBefore(base, WINDOW_HOURS + 4.5);
    await seedEventReceivedAt(org.id, store.id, eventAt);
    await processWebhookSilenceCheck(firstCheckAt);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    // Later window: no event in it, but new orders arrived through the poll.
    await seedOrdersPlacedAt(org.id, store.id, 3, hoursBefore(base, INSIDE_WINDOW_H));
    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(2);
    expect(warns[1]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 3,
      lastEventAt: eventAt.toISOString(),
    });
  });

  it('keeps the hold of the first sighting while the webhook is re-registered every tick', async () => {
    // A register loop (probe off with a dead tunnel, or deliveries rejected so
    // the webhook keeps being re-registered) refreshes webhookActiveAt every hour,
    // so that column never ages past the window. The hold does not reset.
    // Ticks in hours before `base`: 3, 2, 1, 0 (one hour apart).
    const base = Date.now();
    const firstTick = hoursBefore(base, 3);
    // Every later tick sees a webhook re-registered a minute before it.
    const laterTicks = [2, 1, 0].map((h) => {
      const at = hoursBefore(base, h);
      return { at, reRegisteredAt: new Date(at.getTime() - 60_000) };
    });
    const registeredAt = new Date(firstTick.getTime() - OUTSIDE_WINDOW_H * HOUR_MS);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, { webhookActiveAt: registeredAt });
    const warnSpy = vi.spyOn(syncLog, 'warn');

    // First sighting: no order yet, so nothing to judge; the hold is recorded.
    await processWebhookSilenceCheck(firstTick);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    // Orders arrive through the poll during the re-register loop. Still no delivery.
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, 2.5));
    for (const tick of laterTicks) {
      await reRegisterWebhookAt(store.id, tick.reRegisteredAt);
      await processWebhookSilenceCheck(tick.at);
    }

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 2,
      lastEventAt: null,
      // The first later tick warns: its hold still dates from the first sighting
      // while the column already carries that tick's re-registration.
      heldSince: registeredAt.toISOString(),
      webhookActiveAt: laterTicks[0]?.reRegisteredAt.toISOString(),
    });
  });

  it('starts the hold at the webhookActiveAt read on the first sighting, not at the sighting', async () => {
    // The first tick, 2h before `base`, sees a webhook registered W+4 hours before
    // `base`. A hold counted from the sighting would be 2h old at `base`, too young
    // to judge; counted from webhookActiveAt it is mature (already at the first
    // tick). The orders are seeded after the first tick: the order count has no
    // upper bound at the tick's clock, so seeding them up front would make the
    // first tick warn.
    const base = Date.now();
    const registeredAt = hoursBefore(base, WINDOW_HOURS + 4);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, { webhookActiveAt: registeredAt });
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(hoursBefore(base, 2));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, 1));
    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 2,
      heldSince: registeredAt.toISOString(),
    });
  });

  it('holds from the first tick that sees the store when webhookActiveAt is null', async () => {
    // Ticks in hours before `base`: W+1 (first sighting, hold starts there), 2, 0.
    // The orders are placed W/2 before `base` and seeded up front, so only the
    // hold's age keeps the first two ticks quiet.
    const base = Date.now();
    const firstSighting = hoursBefore(base, OUTSIDE_WINDOW_H);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, { webhookActiveAt: null });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(firstSighting);
    await processWebhookSilenceCheck(hoursBefore(base, 2));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 2,
      heldSince: firstSighting.toISOString(),
      webhookActiveAt: null,
    });
  });

  it('keeps the hold and its warning while the 401 self-heal has cleared only the secret', async () => {
    // The API's self-heal nulls webhookSecret and keeps webhookId; the reconciler
    // then rotates a fresh secret and re-stamps webhookActiveAt. A tick landing in
    // that gap judges nothing, and must not end the hold (nor its warning).
    // Ticks in hours before `base` (W = the silence window):
    //   W+3 mature and silent: warned | W+2 secret cleared: not judged
    //   W+1 secret rotated a minute earlier: same hold, already warned
    //   0   a window after the rotation, new poll orders, still no event: quiet
    const base = Date.now();
    const firstTick = hoursBefore(base, WINDOW_HOURS + 3);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: new Date(firstTick.getTime() - OUTSIDE_WINDOW_H * HOUR_MS),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, WINDOW_HOURS + 4));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const findFirstSpy = vi.spyOn(prisma.webhookEvent, 'findFirst');

    await processWebhookSilenceCheck(firstTick);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    await clearWebhookSecret(store.id);
    const lookupsBeforeGap = findFirstSpy.mock.calls.length;
    await processWebhookSilenceCheck(hoursBefore(base, WINDOW_HOURS + 2));
    expect(findFirstSpy.mock.calls.length).toBe(lookupsBeforeGap);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    const rotationTick = hoursBefore(base, WINDOW_HOURS + 1);
    await rotateWebhookSecretAt(store.id, new Date(rotationTick.getTime() - 60_000));
    await processWebhookSilenceCheck(rotationTick);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    // A hold restarted at the rotation would be mature here and warn a second time.
    await seedOrdersPlacedAt(org.id, store.id, 1, hoursBefore(base, 1));
    await processWebhookSilenceCheck(new Date(base));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);
  });

  it('judges a store that matured across the 401 self-heal gap by its original hold', async () => {
    // Ticks in hours before `base`: 3 (hold starts at W+1, still too young),
    // 2 (secret cleared: not judged), 0 (secret rotated 1h earlier). A hold
    // restarted at the rotation would be an hour old at `base` and never mature
    // while the self-heal keeps cycling; the original one is a window old.
    const base = Date.now();
    const registeredAt = hoursBefore(base, OUTSIDE_WINDOW_H);
    const rotatedAt = hoursBefore(base, 1);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, { webhookActiveAt: registeredAt });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, 0.5));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(hoursBefore(base, 3));
    await clearWebhookSecret(store.id);
    await processWebhookSilenceCheck(hoursBefore(base, 2));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    await rotateWebhookSecretAt(store.id, rotatedAt);
    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 2,
      heldSince: registeredAt.toISOString(),
      webhookActiveAt: rotatedAt.toISOString(),
    });
  });

  it('starts a new hold period when the webhook pointer is cleared and set again', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 3),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));
    await processWebhookSilenceCheck(new Date(base));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    // The pointer is cleared (a tick sees the store without a webhook), then a
    // webhook is registered again: a new hold period that may warn anew.
    await prisma.store.update({
      where: { id: store.id },
      data: { webhookId: null, webhookSecret: null, webhookActiveAt: null },
    });
    await processWebhookSilenceCheck(new Date(base));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(1);

    await prisma.store.update({
      where: { id: store.id },
      data: {
        webhookId: 'wh-registered-again',
        webhookSecret: 'test-encrypted-webhook-secret',
        webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
      },
    });
    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(2);
    expect(warns[1]).toMatchObject({
      storeId: store.id,
      webhookId: 'wh-registered-again',
      ordersInWindow: 2,
    });

    // The new period's warning is itself fire-once.
    await processWebhookSilenceCheck(new Date(base));
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(2);
  });

  it('does not judge a webhook registered more recently than the window', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, INSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
  });

  it('stays quiet when no order was placed inside the window', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H + 1),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, OUTSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
  });

  it('counts only the buffer rows placed in the window that no webhook delivered', async () => {
    // Buffer rows are counted by the instant the order was placed (the ISO
    // `mapped_order.orderDate`), and only when no webhook event exists for the
    // same package. The delivered rows below pair an in-window order with an event
    // received before the window so that the event rule alone excludes them.
    const base = Date.now();
    const insideAt = hoursBefore(base, INSIDE_WINDOW_H);
    const inside = { createdAt: insideAt, mappedOrderDate: insideAt.toISOString() };
    const lastEventAt = hoursBefore(base, OUTSIDE_WINDOW_H);
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 3),
    });
    // Another webhook store whose only in-window buffer row came by webhook.
    const delivered = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 3),
    });
    // A store without a webhook (never a candidate) with a poll-only buffer row.
    const plain = await createStore(org.id);

    // Not counted: created (and placed) before the window.
    await seedBufferRow(org.id, store.id, {
      createdAt: lastEventAt,
      mappedOrderDate: lastEventAt.toISOString(),
    });
    // Not counted: the placement instant cannot be read from the row.
    await seedBufferRow(org.id, store.id, { createdAt: insideAt, mappedOrderDate: null });
    await seedBufferRow(org.id, store.id, { createdAt: insideAt, mappedOrderDate: 'not-a-date' });
    // Not counted: delivered by webhook.
    await seedBufferRow(org.id, store.id, { ...inside, platformOrderId: 'pkg-store-webhook' });
    await seedEventReceivedAt(org.id, store.id, lastEventAt, 'pkg-store-webhook');
    // Counted: no webhook event at all.
    await seedBufferRow(org.id, store.id, inside);
    // Counted: the only event for this package id belongs to another store.
    await seedBufferRow(org.id, store.id, { ...inside, platformOrderId: 'pkg-other-store-event' });
    await seedEventReceivedAt(org.id, delivered.id, lastEventAt, 'pkg-other-store-event');
    // Not counted for `store`: rows of other stores.
    await seedBufferRow(org.id, delivered.id, {
      ...inside,
      platformOrderId: 'pkg-delivered-webhook',
    });
    await seedEventReceivedAt(org.id, delivered.id, lastEventAt, 'pkg-delivered-webhook');
    await seedBufferRow(org.id, plain.id, inside);
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: store.id,
      ordersInWindow: 2,
      lastEventAt: lastEventAt.toISOString(),
    });
  });

  it('does not count buffer rows a later sync wrote for orders placed before the hold', async () => {
    // A newly connected store has no costs yet, so a sync buffers today's earlier
    // orders. Their rows are created at sync time, inside the window, but those
    // orders were placed before the webhook was held, so no event exists for them.
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedBufferRow(org.id, store.id, {
      createdAt: hoursBefore(base, INSIDE_WINDOW_H),
      mappedOrderDate: hoursBefore(base, OUTSIDE_WINDOW_H + 2).toISOString(),
    });
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
  });

  it('skips a tick that starts while the previous one is still running', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const findManySpy = vi.spyOn(prisma.store, 'findMany');

    // Not awaited: the first tick is now waiting on its store query.
    const first = processWebhookSilenceCheck(new Date(base));
    await processWebhookSilenceCheck(new Date(base));

    // The overlapping tick returned without a single query.
    expect(findManySpy).toHaveBeenCalledTimes(1);
    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);

    await first;
    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ storeId: store.id });
    expect(findManySpy).toHaveBeenCalledTimes(1);
  });

  it('treats an event at the window start as healthy and a hold of exactly one window as mature', async () => {
    const base = Date.now();
    const windowStart = hoursBefore(base, WINDOW_HOURS);
    const org = await createOrganization();
    // Held for exactly one window, no event: judged and warned.
    const justMature = await seedWebhookStore(org.id, { webhookActiveAt: windowStart });
    await seedOrdersPlacedAt(org.id, justMature.id, 1, hoursBefore(base, INSIDE_WINDOW_H));
    // Last event exactly at the window start: still inside the window, healthy.
    const edgeEvent = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, WINDOW_HOURS * 3),
    });
    await seedOrdersPlacedAt(org.id, edgeEvent.id, 1, hoursBefore(base, INSIDE_WINDOW_H));
    await seedEventReceivedAt(org.id, edgeEvent.id, windowStart);
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ storeId: justMature.id });
  });

  it('judges each store by its own webhook events only', async () => {
    // Store A has the orders; the in-window events belong to B (same org) and to
    // C (another org). Neither may make A look healthy.
    const base = Date.now();
    const old = hoursBefore(base, WINDOW_HOURS * 3);
    const org = await createOrganization();
    const otherOrg = await createOrganization();
    const storeA = await seedWebhookStore(org.id, { webhookActiveAt: old });
    const storeB = await seedWebhookStore(org.id, { webhookActiveAt: old });
    const storeC = await seedWebhookStore(otherOrg.id, { webhookActiveAt: old });
    await seedOrdersPlacedAt(org.id, storeA.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    await seedEventReceivedAt(org.id, storeB.id, hoursBefore(base, INSIDE_WINDOW_H));
    await seedEventReceivedAt(otherOrg.id, storeC.id, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const findFirstSpy = vi.spyOn(prisma.webhookEvent, 'findFirst');

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ storeId: storeA.id, ordersInWindow: 2, lastEventAt: null });
    // The event lookup is scoped to the store AND its organization.
    expect(findFirstSpy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: org.id, storeId: storeA.id } }),
    );
  });

  it.each(EXCLUDED_STORE_CASES)('never evaluates $name', async (excluded) => {
    // Everything else says "silent" (old webhook, orders in the window, no event),
    // so the candidate filter is the only reason the store is left out.
    const base = Date.now();
    const org = await createOrganization();
    const store = await seedWebhookStore(org.id, {
      webhookId: excluded.webhookId,
      webhookSecret: excluded.webhookSecret,
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
      store: excluded.store,
    });
    await seedOrdersPlacedAt(org.id, store.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const findFirstSpy = vi.spyOn(prisma.webhookEvent, 'findFirst');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
    expect(findFirstSpy).not.toHaveBeenCalled();
  });

  it('skips PRODUCTION stores while this deployment keeps them out of webhook registration', async () => {
    vi.stubEnv(GATE_ENV, 'false');
    const base = Date.now();
    const org = await createOrganization();
    const production = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, production.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const findFirstSpy = vi.spyOn(prisma.webhookEvent, 'findFirst');

    await processWebhookSilenceCheck(new Date(base));

    expect(callsFor(warnSpy, SILENT_EVENT)).toHaveLength(0);
    expect(findFirstSpy).not.toHaveBeenCalled();

    // Same conditions on a SANDBOX store: the gate never applies to it.
    const sandbox = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
      store: { environment: StoreEnvironment.SANDBOX },
    });
    await seedOrdersPlacedAt(org.id, sandbox.id, 2, hoursBefore(base, INSIDE_WINDOW_H));

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({
      storeId: sandbox.id,
      environment: StoreEnvironment.SANDBOX,
    });
    expect(findFirstSpy).toHaveBeenCalledTimes(1);
  });

  it('warns only the store with orders in the window and keeps the counts per store', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const busy = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    const quiet = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, busy.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookSilenceCheck(new Date(base));

    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ storeId: busy.id, ordersInWindow: 2 });
    expect(warns.some((ctx) => ctx.storeId === quiet.id)).toBe(false);
  });

  it('isolates a failing store: the other store is still evaluated', async () => {
    const base = Date.now();
    const org = await createOrganization();
    const storeA = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    const storeB = await seedWebhookStore(org.id, {
      webhookActiveAt: hoursBefore(base, OUTSIDE_WINDOW_H),
    });
    await seedOrdersPlacedAt(org.id, storeA.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    await seedOrdersPlacedAt(org.id, storeB.id, 2, hoursBefore(base, INSIDE_WINDOW_H));
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const errorSpy = vi.spyOn(syncLog, 'error');
    // The first evaluated store's event lookup fails; the second falls through to
    // the real query. findMany order is unspecified, so the assertions below do
    // not depend on which store came first.
    vi.spyOn(prisma.webhookEvent, 'findFirst').mockRejectedValueOnce(new Error('db hiccup'));

    await expect(processWebhookSilenceCheck(new Date(base))).resolves.toBeUndefined();

    const errors = callsFor(errorSpy, STORE_ERROR_EVENT);
    const warns = callsFor(warnSpy, SILENT_EVENT);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      syncType: 'webhook-silence-check',
      errorMessage: 'db hiccup',
    });
    expect(warns).toHaveLength(1);
    const touched = [errors[0]?.storeId, warns[0]?.storeId];
    expect(new Set(touched)).toEqual(new Set([storeA.id, storeB.id]));
  });
});
