import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { seedBaseConfiguration } from "@/modules/dev/fixtures";
import {
  SYNTHETIC_PROFILE,
  maximumMicros,
  monthLedger,
  reconcile,
  reserve,
  settle,
  turnKeyHash,
} from "@/modules/neza/budget";
import { readCounters, recordMetric } from "@/modules/neza/metrics";
import { ownerQuery, resetDatabase } from "./harness";

// Neza interpreter ledger (plan task 4): real PostgreSQL, no provider. The synthetic profile
// costs at most 339 micros per turn (10 fixed + 263 input + 66 output, each rounded up).

const MAX = maximumMicros(SYNTHETIC_PROFILE);
/** Usage at the edge of the envelope costs exactly the maximum. */
const FULL = { inputUnits: SYNTHETIC_PROFILE.maxInputUnits, outputUnits: SYNTHETIC_PROFILE.maxOutputUnits };
const DEC = new Date("2026-12-15T12:00:00Z");
const session = () => createHash("sha256").update(randomUUID()).digest("hex");
const turn = (sessionHash = session(), locale: "en" | "fr" = "en") => ({ sessionHash, turnId: randomUUID(), locale });

async function configure(neza: { enabled?: boolean; profile?: string | null; currency?: string | null; allowanceMicros?: number | null }) {
  const latest = await db().settingsVersion.findFirstOrThrow({ orderBy: { version: "desc" } });
  const { id: _id, createdAt: _c, supportContact, version, ...rest } = latest;
  await db().settingsVersion.create({
    data: {
      ...rest,
      supportContact: supportContact ?? undefined,
      version: version + 1,
      reason: "test",
      ...(neza.enabled !== undefined ? { nezaEnabled: neza.enabled } : {}),
      ...(neza.profile !== undefined ? { nezaProfile: neza.profile } : {}),
      ...(neza.currency !== undefined ? { nezaCurrency: neza.currency } : {}),
      ...(neza.allowanceMicros !== undefined
        ? { nezaAllowanceMicros: neza.allowanceMicros === null ? null : BigInt(neza.allowanceMicros) }
        : {}),
    },
  });
}

async function month(day: string) {
  const { rows } = await ownerQuery(
    `SELECT reserved_micros::int AS reserved, charged_micros::int AS charged FROM commerce.neza_months WHERE month = $1::date AND currency = 'USD'`,
    [day],
  );
  return rows[0] as { reserved: number; charged: number } | undefined;
}

async function reservation(id: string) {
  const { rows } = await ownerQuery(
    `SELECT month::text AS month, state, charged_micros::int AS charged, maximum_micros::int AS maximum, locale, turn_key
       FROM commerce.neza_reservations WHERE id = $1`,
    [id],
  );
  return rows[0] as { month: string; state: string; charged: number | null; maximum: number; locale: string; turn_key: string };
}

beforeEach(async () => {
  await resetDatabase();
  await seedBaseConfiguration({
    neza: { enabled: true, profile: "synthetic-v1", currency: "USD", allowanceMicros: 2 * MAX },
  });
});

describe("Neza spending ledger", () => {
  it("bounds a call by the fixed charge, full prompt and maximum output", () => {
    expect(MAX).toBe(10 + 263 + 66);
  });

  it("with room for two calls, seven concurrent turns produce exactly two unique reservations", async () => {
    const results = await Promise.all(Array.from({ length: 7 }, () => reserve(turn(), "synthetic-v1", DEC)));
    const wins = results.filter((r) => r.ok);
    expect(wins).toHaveLength(2);
    expect(new Set(wins.map((r) => (r.ok ? r.reservationId : "")))).toHaveProperty("size", 2);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.code === "BUDGET_UNAVAILABLE")).toBe(true);
    expect(await month("2026-12-01")).toEqual({ reserved: 2 * MAX, charged: 0 });
    expect(await db().nezaReservation.count()).toBe(2);
  });

  it("dispatches a turn key once, even when retried concurrently, but namespaces it by session", async () => {
    const t = turn();
    const results = await Promise.all(Array.from({ length: 5 }, () => reserve(t, "synthetic-v1", DEC)));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok && r.code === "DUPLICATE_TURN")).toHaveLength(4);
    // Another guest session may use the same client UUID.
    const other = await reserve({ ...t, sessionHash: session() }, "synthetic-v1", DEC);
    expect(other.ok).toBe(true);
    // A duplicate is reported even when the month is now full.
    expect(await reserve(t, "synthetic-v1", DEC)).toEqual({ ok: false, code: "DUPLICATE_TURN" });
    // Only opaque keys are stored, never the session hash or turn UUID.
    const stored = await reservation((results.find((r) => r.ok) as { reservationId: string }).reservationId);
    expect(stored.turn_key).toBe(turnKeyHash(t.sessionHash, t.turnId));
    expect(stored.turn_key).not.toContain(t.sessionHash);
    expect(stored.turn_key).not.toContain(t.turnId);
  });

  it("settles known usage once in the original month and releases only the unused difference", async () => {
    const r = await reserve(turn(), "synthetic-v1", DEC);
    if (!r.ok) throw new Error("reservation refused");
    expect(r.maximumMicros).toBe(MAX);
    await settle(r.reservationId, { inputUnits: 1, outputUnits: 1 });
    expect(await month("2026-12-01")).toEqual({ reserved: 0, charged: 12 });
    // A second settlement (a retry, or reconciliation with different numbers) changes nothing.
    await settle(r.reservationId, FULL);
    await settle(r.reservationId, null);
    expect(await month("2026-12-01")).toEqual({ reserved: 0, charged: 12 });
    expect(await reservation(r.reservationId)).toMatchObject({ state: "SETTLED", charged: 12 });
    // Settling an unknown or malformed ID is a no-op, never an error.
    await expect(settle(randomUUID(), { inputUnits: 1, outputUnits: 1 })).resolves.toBeUndefined();
    await expect(settle("not-a-uuid", null)).resolves.toBeUndefined();
  });

  it("keeps the full maximum for unknown usage or a crash, then reconciles idempotently", async () => {
    const unknown = await reserve(turn(), "synthetic-v1", DEC);
    const crashed = await reserve(turn(), "synthetic-v1", DEC);
    if (!unknown.ok || !crashed.ok) throw new Error("reservation refused");
    await settle(unknown.reservationId, null);
    // Usage outside the profile envelope is not trusted either.
    await settle(crashed.reservationId, { inputUnits: SYNTHETIC_PROFILE.maxInputUnits + 1, outputUnits: 0 });
    expect(await reservation(unknown.reservationId)).toMatchObject({ state: "UNKNOWN", charged: null });
    expect(await reservation(crashed.reservationId)).toMatchObject({ state: "UNKNOWN", charged: null });
    expect(await month("2026-12-01")).toEqual({ reserved: 2 * MAX, charged: 0 });
    expect(await reserve(turn(), "synthetic-v1", DEC)).toEqual({ ok: false, code: "BUDGET_UNAVAILABLE" });

    await reconcile(unknown.reservationId, { inputUnits: 100, outputUnits: 10 });
    await reconcile(unknown.reservationId, { inputUnits: 100, outputUnits: 10 });
    expect(await month("2026-12-01")).toEqual({ reserved: MAX, charged: 12 });
    expect(await reserve(turn(), "synthetic-v1", DEC)).toEqual({ ok: false, code: "BUDGET_UNAVAILABLE" });
  });

  it("charges a call to its dispatch month across UTC midnight and gives the new month its own allowance", async () => {
    const t = turn(session(), "fr");
    const late = await reserve(t, "synthetic-v1", new Date("2026-12-31T23:59:59.900Z"));
    if (!late.ok) throw new Error("reservation refused");
    // A transport replay after month-end still finds the original reservation.
    expect(await reserve(t, "synthetic-v1", new Date("2027-01-01T00:00:00.100Z"))).toEqual({ ok: false, code: "DUPLICATE_TURN" });
    await settle(late.reservationId, FULL);
    expect(await reservation(late.reservationId)).toMatchObject({ month: "2026-12-01", state: "SETTLED", charged: MAX });
    expect(await month("2026-12-01")).toEqual({ reserved: 0, charged: MAX });
    expect(await month("2027-01-01")).toBeUndefined();

    const jan = await Promise.all(Array.from({ length: 3 }, () => reserve(turn(), "synthetic-v1", new Date("2027-01-01T00:00:01Z"))));
    expect(jan.filter((r) => r.ok)).toHaveLength(2);
    expect(await month("2027-01-01")).toEqual({ reserved: 2 * MAX, charged: 0 });
    const ledger = await monthLedger(new Date("2026-12-20T00:00:00Z"), "USD");
    expect(ledger).toEqual({ month: "2026-12-01", currency: "USD", reservedMicros: 0, chargedMicros: MAX, chargedByLocale: { en: 0, fr: MAX } });
  });

  it("fails closed on disabled, mismatched, missing or lowered configuration", async () => {
    const charged = await reserve(turn(), "synthetic-v1", DEC);
    if (!charged.ok) throw new Error("reservation refused");
    await settle(charged.reservationId, FULL);

    const refused = { ok: false, code: "BUDGET_UNAVAILABLE" };
    expect(await reserve(turn(), "unknown-profile", DEC)).toEqual(refused);
    for (const change of [
      { enabled: false },
      { profile: null },
      { currency: "EUR" },
      { allowanceMicros: null },
      { allowanceMicros: 0 },
      // A lower allowance stops new calls once existing charges reach it.
      { allowanceMicros: MAX + MAX - 1 },
    ]) {
      await configure({ enabled: true, profile: "synthetic-v1", currency: "USD", allowanceMicros: 2 * MAX });
      await configure(change);
      expect(await reserve(turn(), "synthetic-v1", DEC), JSON.stringify(change)).toEqual(refused);
    }
    // Restoring the configuration restores typed dispatch; nothing was reserved meanwhile.
    await configure({ enabled: true, profile: "synthetic-v1", currency: "USD", allowanceMicros: 2 * MAX });
    expect((await reserve(turn(), "synthetic-v1", DEC)).ok).toBe(true);
    expect(await month("2026-12-01")).toEqual({ reserved: MAX, charged: MAX });
  });

  it("rejects malformed turn keys without touching the ledger", async () => {
    for (const bad of [
      { sessionHash: "short", turnId: randomUUID(), locale: "en" as const },
      { sessionHash: session(), turnId: "not-a-uuid", locale: "en" as const },
      { sessionHash: session(), turnId: randomUUID(), locale: "de" as "en" },
    ]) {
      expect(await reserve(bad, "synthetic-v1", DEC)).toEqual({ ok: false, code: "BUDGET_UNAVAILABLE" });
    }
    expect(await month("2026-12-01")).toBeUndefined();
  });
});

describe("Neza aggregate counters", () => {
  it("counts allowlisted keys atomically and drops anything else", async () => {
    await Promise.all([
      ...Array.from({ length: 5 }, () => recordMetric({ locale: "fr", event: "PRODUCT_OPEN" })),
      recordMetric({ locale: "en", event: "UNRESOLVED_TOPIC", topic: "delivery" }),
      recordMetric({ locale: "en", event: "TURN_COMPLETED", durationMs: 2_500 }),
      // Outside the allowlist: dropped without throwing.
      recordMetric({ locale: "de" as "en", event: "PRODUCT_OPEN" }),
      recordMetric({ locale: "en", event: "RAW_TEXT" as "PRODUCT_OPEN" }),
      recordMetric({ locale: "en", event: "UNRESOLVED_TOPIC", topic: "Une huile sans parfum" as "delivery" }),
      // Extra fields never reach the key: this counts as a plain English product open.
      recordMetric({ locale: "en", event: "PRODUCT_OPEN", productId: randomUUID() } as never),
    ]);
    const today = new Date().toISOString().slice(0, 10);
    const rows = await readCounters(today, today);
    expect(rows).toEqual([
      { day: today, locale: "en", event: "PRODUCT_OPEN", topic: "", latencyBucket: "", count: 1 },
      { day: today, locale: "en", event: "TURN_COMPLETED", topic: "", latencyBucket: "LT_3S", count: 1 },
      { day: today, locale: "en", event: "UNRESOLVED_TOPIC", topic: "delivery", latencyBucket: "", count: 1 },
      { day: today, locale: "fr", event: "PRODUCT_OPEN", topic: "", latencyBucket: "", count: 5 },
    ]);
  });
});
