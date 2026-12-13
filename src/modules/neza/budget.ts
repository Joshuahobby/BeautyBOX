import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { transaction, isUniqueViolation, type Tx } from "@/server/db";
import { serverEnv } from "@/server/env";
import { now as clockNow } from "@/modules/shared/clock";
import { currentSettings } from "@/modules/settings/settings";
import { logEvent } from "@/server/log";

// Neza interpreter spending ledger (plan task 4, DR-108).
//
// - A profile binds processor, model, tariff and bilingual notice revision. Tariffs stay
//   server-side; the browser only ever sees the public processor name and notice version.
// - Amounts are integer micros (1e-6) of the billing currency. Every metered component
//   rounds UP, and the maximum includes the fixed charge, the full input envelope and
//   the maximum output, so a reservation is a true upper bound.
// - reserve() runs one short transaction: it reads the current audited allowance, locks
//   the UTC month row and enforces charged + reserved + maximum <= allowance. It commits
//   before the caller performs any network I/O. One dispatch per turn key, ever: the key
//   is unique across months, so a replay after month-end still finds its reservation.
// - settle() charges known usage to the reservation's ORIGINAL month and releases only
//   the known unused difference. Unknown usage (or a crash before settlement) keeps the
//   full maximum outstanding until reliable provider usage reconciles it. Settling is
//   idempotent and never throws, so a ledger failure can never trigger another call.
// - Nothing here stores text, product, shopper or raw session identifiers.

export type NezaProfile = {
  id: string;
  /** Public processor name, shown in the pre-submit notice. */
  processor: string;
  model: string;
  tariffVersion: string;
  disclosureVersion: string;
  currency: string;
  /** Hard input/output envelope; usage outside it is treated as unknown. */
  maxInputUnits: number;
  maxOutputUnits: number;
  /** Fixed charge per call, in micros. */
  fixedMicros: number;
  /** Metered prices in micros per million units. */
  inputMicrosPerMillion: number;
  outputMicrosPerMillion: number;
  /** Environments in which the profile may dispatch. */
  environments: readonly string[];
};

/**
 * Local simulated interpreter. It never contacts a provider and costs nothing real; its
 * nominal tariff exists so the ledger is exercised exactly as a paid profile would be.
 */
export const SYNTHETIC_PROFILE = Object.freeze({
  id: "synthetic-v1",
  processor: "BeautyBOX synthetic interpreter",
  model: "synthetic-v1",
  tariffVersion: "synthetic-v1",
  disclosureVersion: "synthetic-v1",
  currency: "USD",
  // Synthetic usage counts characters / 4; up to three calls carry the shop's information.
  maxInputUnits: 65_536,
  maxOutputUnits: 4096,
  fixedMicros: 10,
  inputMicrosPerMillion: 4_000,
  outputMicrosPerMillion: 16_000,
  environments: Object.freeze(["local", "test"]),
} as const satisfies NezaProfile);

/**
 * Hosted interpreter through OpenRouter (DR-111): Claude Haiku 5.5, with Gemini 3.1
 * Flash-Lite as the backup OpenRouter tries in the same request if Haiku fails. Only
 * endpoints that neither train on nor keep the text are used. The tariff is the backup's
 * price, the higher of the two, so a reservation covers whichever model answers; settling
 * at that price over-counts a Haiku reply, never under-counts. OpenRouter charges its fee
 * when credit is bought, not per call. Prices from openrouter.ai/api/v1/models, 11 December 2026.
 */
export const OPENROUTER_PROFILE = Object.freeze({
  id: "openrouter-v1",
  processor: "OpenRouter (Anthropic Claude Haiku 5.5; Google Gemini 3.1 Flash-Lite as backup)",
  model: "anthropic/claude-haiku-5.5",
  tariffVersion: "openrouter-2026-12-11",
  // v3 (DR-114): the notice says Neza is a chat that reads the recent conversation.
  disclosureVersion: "openrouter-v3",
  currency: "USD",
  // One reservation covers every call of one message (DR-114): at most three, each with
  // the instructions and the shop's information (about 9,000 tokens), the recent
  // conversation and tool results, and up to 500 tokens out.
  maxInputUnits: 40_960,
  maxOutputUnits: 1536,
  fixedMicros: 0,
  inputMicrosPerMillion: 250_000,
  outputMicrosPerMillion: 1_500_000,
  // Hosted environments too: Neza stays off there until staff switch it on (DR-111).
  environments: Object.freeze(["local", "test", "staging", "production"]),
} as const satisfies NezaProfile);

const PROFILES: Readonly<Record<string, NezaProfile>> = Object.freeze({
  [SYNTHETIC_PROFILE.id]: SYNTHETIC_PROFILE,
  [OPENROUTER_PROFILE.id]: OPENROUTER_PROFILE,
});

/** The approved profile for an ID, or null when unknown. */
export function nezaProfile(id: string | null | undefined): NezaProfile | null {
  if (!id || !Object.hasOwn(PROFILES, id)) return null;
  return PROFILES[id]!;
}

/** Profile IDs staff may select in the given environment. */
export function selectableProfiles(appEnv: string): string[] {
  return Object.values(PROFILES)
    .filter((p) => p.environments.includes(appEnv))
    .map((p) => p.id);
}

export type Usage = { inputUnits: number; outputUnits: number };

const ceilDiv = (units: number, perMillion: number) =>
  Number((BigInt(units) * BigInt(perMillion) + 999_999n) / 1_000_000n);

/**
 * Cost of one call in micros: fixed charge plus each metered component rounded up.
 * Returns null for partial, negative, non-integer or out-of-envelope usage.
 */
export function usageMicros(usage: Usage, profile: NezaProfile = SYNTHETIC_PROFILE): number | null {
  const { inputUnits, outputUnits } = usage;
  if (!Number.isSafeInteger(inputUnits) || !Number.isSafeInteger(outputUnits)) return null;
  if (inputUnits < 0 || outputUnits < 0) return null;
  if (inputUnits > profile.maxInputUnits || outputUnits > profile.maxOutputUnits) return null;
  return (
    profile.fixedMicros +
    ceilDiv(inputUnits, profile.inputMicrosPerMillion) +
    ceilDiv(outputUnits, profile.outputMicrosPerMillion)
  );
}

/** Upper bound for one call: fixed charge, full prompt envelope and maximum output. */
export function maximumMicros(profile: NezaProfile): number {
  return usageMicros({ inputUnits: profile.maxInputUnits, outputUnits: profile.maxOutputUnits }, profile)!;
}

/** First day of the UTC month containing `at`, as a DATE value. */
export function utcMonth(at: Date): Date {
  return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
}

export type TurnKey = { sessionHash: string; turnId: string; locale: "en" | "fr" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Opaque, session-namespaced key: two sessions may use the same turn UUID. */
export function turnKeyHash(sessionHash: string, turnId: string): string {
  return createHash("sha256")
    .update(`neza-turn:v1\u0000${sessionHash}\u0000${turnId.toLowerCase()}`)
    .digest("hex");
}

export type ReserveResult =
  | { ok: true; reservationId: string; maximumMicros: number }
  | { ok: false; code: "DUPLICATE_TURN" | "BUDGET_UNAVAILABLE" };

const UNAVAILABLE = { ok: false, code: "BUDGET_UNAVAILABLE" } as const;
const DUPLICATE = { ok: false, code: "DUPLICATE_TURN" } as const;

async function turnExists(tx: Tx, turnKey: string): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM commerce.neza_reservations WHERE turn_key = ${turnKey}`;
  return rows.length > 0;
}

/**
 * Reserve the maximum cost of one interpreter call for this turn. Fails closed: an unknown
 * profile or tariff, a profile that does not match the live settings, a currency mismatch,
 * a missing allowance, a disabled feature, an exhausted month or an unavailable ledger all
 * return BUDGET_UNAVAILABLE. The reservation is committed when this resolves.
 */
export async function reserve(turn: TurnKey, profileId: string, now: Date = clockNow()): Promise<ReserveResult> {
  if (
    typeof turn?.sessionHash !== "string" ||
    turn.sessionHash.length < 16 ||
    turn.sessionHash.length > 256 ||
    typeof turn.turnId !== "string" ||
    !UUID.test(turn.turnId) ||
    (turn.locale !== "en" && turn.locale !== "fr")
  )
    return UNAVAILABLE;
  const profile = nezaProfile(profileId);
  if (!profile || !profile.environments.includes(serverEnv().APP_ENV)) return UNAVAILABLE;
  const maximum = maximumMicros(profile);
  if (!Number.isSafeInteger(maximum) || maximum <= 0) return UNAVAILABLE;
  const turnKey = turnKeyHash(turn.sessionHash, turn.turnId);
  const month = utcMonth(now);
  // Raw SQL takes the month as a YYYY-MM-DD literal so the session time zone cannot shift it.
  const day = month.toISOString().slice(0, 10);

  try {
    return await transaction<ReserveResult>(async (tx) => {
      // A duplicate is reported before any budget decision, whatever the month.
      if (await turnExists(tx, turnKey)) return DUPLICATE;

      const settings = await currentSettings(tx);
      const allowance = settings.nezaAllowanceMicros;
      const blocked = !settings.nezaEnabled ? "DISABLED"
        : settings.nezaProfile !== profile.id ? "PROFILE_MISMATCH"
        : settings.nezaCurrency !== profile.currency ? "CURRENCY_MISMATCH"
        : allowance === null || allowance < 0n ? "NO_ALLOWANCE"
        : null;
      if (blocked || allowance === null) {
        logEvent("warn", "neza.budget.unavailable", { reason: blocked ?? "NO_ALLOWANCE" });
        return UNAVAILABLE;
      }

      // Initialise the month lazily, then serialise every decision for it on its row.
      await tx.$executeRaw`
        INSERT INTO commerce.neza_months (month, currency) VALUES (${day}::date, ${profile.currency})
        ON CONFLICT (month, currency) DO NOTHING`;
      const [row] = await tx.$queryRaw<{ reserved: bigint; charged: bigint }[]>`
        SELECT reserved_micros AS reserved, charged_micros AS charged
          FROM commerce.neza_months
         WHERE month = ${day}::date AND currency = ${profile.currency}
           FOR UPDATE`;
      if (!row) return UNAVAILABLE;
      // Re-check under the lock: a same-month duplicate committed while we waited.
      if (await turnExists(tx, turnKey)) return DUPLICATE;
      if (row.charged + row.reserved + BigInt(maximum) > allowance) {
        logEvent("warn", "neza.budget.unavailable", { reason: "MONTH_EXHAUSTED" });
        return UNAVAILABLE;
      }

      const [created] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO commerce.neza_reservations
               (turn_key, month, currency, locale, state, settings_version, profile, tariff_version, maximum_micros)
        VALUES (${turnKey}, ${day}::date, ${profile.currency}, ${turn.locale}, 'RESERVED', ${settings.version},
                ${profile.id}, ${profile.tariffVersion}, ${BigInt(maximum)})
        RETURNING id::text AS id`;
      if (!created) return UNAVAILABLE;
      await tx.$executeRaw`
        UPDATE commerce.neza_months
           SET reserved_micros = reserved_micros + ${BigInt(maximum)}, updated_at = now()
         WHERE month = ${day}::date AND currency = ${profile.currency}`;
      return { ok: true, reservationId: created.id, maximumMicros: maximum };
    });
  } catch (error) {
    // A concurrent duplicate in another month loses on the unique turn key.
    if (isDuplicateKey(error)) return DUPLICATE;
    logEvent("error", "neza.budget.reserve_failed", { code: errorCode(error) });
    return UNAVAILABLE;
  }
}

/**
 * Settle a reservation with the provider's reported usage, or null when usage is unknown.
 * Known usage is charged to the reservation's original month and the unused difference is
 * released. Unknown or out-of-envelope usage marks the reservation UNKNOWN and keeps the
 * full maximum outstanding. A later call with known usage reconciles an UNKNOWN or
 * still-RESERVED reservation; a SETTLED one is never changed. Never throws.
 */
export async function settle(reservationId: string, usage: Usage | null): Promise<void> {
  if (typeof reservationId !== "string" || !UUID.test(reservationId)) return;
  try {
    await transaction(async (tx) => {
      const [found] = await tx.$queryRaw<{ month: string; currency: string }[]>`
        SELECT month::text AS month, currency FROM commerce.neza_reservations WHERE id = ${reservationId}::uuid`;
      if (!found) return;
      // Lock order matches reserve(): month row first, then the reservation.
      await tx.$queryRaw`
        SELECT 1 FROM commerce.neza_months
         WHERE month = ${found.month}::date AND currency = ${found.currency} FOR UPDATE`;
      const [r] = await tx.$queryRaw<{ state: string; profile: string; maximum: bigint }[]>`
        SELECT state, profile, maximum_micros AS maximum
          FROM commerce.neza_reservations WHERE id = ${reservationId}::uuid FOR UPDATE`;
      if (!r || r.state === "SETTLED") return;

      const profile = nezaProfile(r.profile);
      const cost = usage && profile ? usageMicros(usage, profile) : null;
      if (cost === null || BigInt(cost) > r.maximum) {
        if (r.state === "RESERVED")
          await tx.$executeRaw`
            UPDATE commerce.neza_reservations SET state = 'UNKNOWN' WHERE id = ${reservationId}::uuid`;
        return;
      }
      const charged = BigInt(cost);
      await tx.$executeRaw`
        UPDATE commerce.neza_reservations
           SET state = 'SETTLED', charged_micros = ${charged}, settled_at = ${clockNow()}
         WHERE id = ${reservationId}::uuid`;
      await tx.$executeRaw`
        UPDATE commerce.neza_months
           SET reserved_micros = reserved_micros - ${r.maximum},
               charged_micros = charged_micros + ${charged},
               updated_at = now()
         WHERE month = ${found.month}::date AND currency = ${found.currency}`;
    });
  } catch (error) {
    // The reservation stays outstanding at its full maximum; nothing is retried.
    logEvent("error", "neza.budget.settle_failed", { code: errorCode(error) });
  }
}

/** Reconcile an UNKNOWN or unsettled reservation from reliable provider usage. Idempotent. */
export const reconcile = settle;

export type MonthLedger = {
  month: string;
  currency: string;
  reservedMicros: number;
  chargedMicros: number;
  /** Settled cost by locale, from settled billing records only. */
  chargedByLocale: { en: number; fr: number };
};

/** Read-only ledger summary for one UTC month (evidence and staff reporting). */
export async function monthLedger(at: Date, currency: string, client: Tx | undefined = undefined): Promise<MonthLedger> {
  const month = utcMonth(at).toISOString().slice(0, 10);
  const run = async (tx: Tx) => {
    const [row] = await tx.$queryRaw<{ reserved: bigint; charged: bigint }[]>`
      SELECT reserved_micros AS reserved, charged_micros AS charged FROM commerce.neza_months
       WHERE month = ${month}::date AND currency = ${currency}`;
    const byLocale = await tx.$queryRaw<{ locale: string; charged: bigint }[]>`
      SELECT locale, COALESCE(SUM(charged_micros), 0)::bigint AS charged
        FROM commerce.neza_reservations
       WHERE month = ${month}::date AND currency = ${currency} AND state = 'SETTLED'
       GROUP BY locale`;
    const pick = (l: string) => Number(byLocale.find((x) => x.locale === l)?.charged ?? 0n);
    return {
      month,
      currency,
      reservedMicros: Number(row?.reserved ?? 0n),
      chargedMicros: Number(row?.charged ?? 0n),
      chargedByLocale: { en: pick("en"), fr: pick("fr") },
    };
  };
  return client ? run(client) : transaction(run);
}

/** Unique violation from the client API (P2002) or raw SQL (SQLSTATE 23505). */
function isDuplicateKey(error: unknown): boolean {
  if (isUniqueViolation(error)) return true;
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  return JSON.stringify(error.meta ?? {}).includes("23505") || /\b23505\b|unique constraint/i.test(error.message);
}

function errorCode(error: unknown): string {
  if (error instanceof Prisma.PrismaClientKnownRequestError) return error.code;
  return error instanceof Error ? error.name : "UNKNOWN";
}
