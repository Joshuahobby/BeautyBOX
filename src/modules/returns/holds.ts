import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { toRwf } from "@/modules/shared/money";
import type { Db, Tx } from "@/server/db";

// The shops' earnings that open return requests hold back from payouts (Phase 2 M4b, DR-203).
//
// Held is what a shop has earned on the orders it still waits for: an open request names units of its own that
// are neither recorded nor returned otherwise. The rest of its balance can go out as before (payouts.ts).
//
// Money already paid out cannot be held. But a payout is not tied to orders, so nobody knows whose earnings it
// paid. What is known: after a payout, all earnings it counted are together at most the balance it left, plus what
// comes back to that balance when an order that was returned before its earning matured gets that earning after all
// (mostLeft). So each payout records that most and those earnings, and the hold is the most that can still be here of
// the orders waited for. Too much rather than too little: money left on the balance counts as theirs as long as it
// can be. It follows that another open request never lowers what is held, and that a payout, which may not take held
// money, never changes it (tests/unit/return-holds.test.ts).
//
// A payout that failed or was cancelled gave its money back, and does not count. One of the build before M4b has
// no record: without it more is held, never less.

/**
 * What one payout recorded, in whole RWF. `balanceLeft`: see mostLeft. `earnings`: each order's part and what it had
 * matured by then, if above 0.
 */
export type PayoutRecord = { balanceLeft: number; earnings: Record<string, number> };

const sum = (values: Iterable<number>) => [...values].reduce((n, value) => n + value, 0);

/**
 * The most that can still be here of the earnings `waiting` names (each once), after these payouts (the first
 * one first), when every order's part has matured `earned` by now.
 */
export function heldEarnings(payouts: PayoutRecord[], earned: Record<string, number>, waiting: string[]): number {
  const most = new Map(waiting.map((id) => [id, 0]));
  let counted: Record<string, number> = {};
  let held = 0;
  const count = (now: Record<string, number>) => {
    for (const id of waiting) {
      const change = Math.max(0, now[id] ?? 0) - Math.max(0, counted[id] ?? 0);
      most.set(id, Math.max(0, most.get(id)! + change));
      held += Math.max(0, change);
    }
    held = Math.min(held, sum(most.values()));
    counted = now;
  };
  for (const { balanceLeft, earnings } of payouts) {
    count(earnings);
    for (const [id, amount] of most) most.set(id, Math.min(amount, balanceLeft));
    held = Math.min(held, balanceLeft);
  }
  count(earned);
  return held;
}

/**
 * The most that a payout can have left of the earnings it counted, when it left `balanceLeft` of the matured balance.
 * `early`: the orders whose earning had not matured, with that earning and what returns had charged them already. A
 * charge counts at once, so until the earning matures it is in effect paid with the other orders' money, which then
 * comes back. What was charged beyond the earning never does.
 */
export const mostLeft = (balanceLeft: number, early: { pending: number; charged: number }[]): number =>
  balanceLeft + sum(early.map(({ pending, charged }) => Math.min(pending, charged)));

/** The part of the matured balance that is held. */
export const heldPart = (maturedRwf: bigint, held: bigint): bigint => (maturedRwf <= 0n ? 0n : held < maturedRwf ? held : maturedRwf);

/** Per shop, its parts of orders (vendor_orders) that an open return request still waits for. One shop, or all. */
export async function awaitedSlices(client: Tx | Db, sellerId: string | null = null): Promise<Map<string, string[]>> {
  const rows = await client.$queryRaw<{ sellerId: string; sliceId: string }[]>`
    SELECT DISTINCT v.seller_id AS "sellerId", v.id AS "sliceId"
      FROM commerce.return_requests r
      JOIN commerce.return_request_lines l ON l.request_id = r.id
      JOIN commerce.order_lines ol ON ol.id = l.order_line_id
      JOIN commerce.variants va ON va.id = ol.variant_id
      JOIN commerce.products p ON p.id = va.product_id
      JOIN commerce.vendor_orders v ON v.order_id = r.order_id AND v.seller_id = p.seller_id AND v.snapshot_revision = ol.snapshot_revision AND v.superseded_at IS NULL
      CROSS JOIN LATERAL (
        SELECT COALESCE(SUM(b.quantity), 0) AS returned, COALESCE(SUM(b.quantity) FILTER (WHERE rr.return_request_id = r.id), 0) AS recorded
          FROM commerce.return_lines b JOIN commerce.return_records rr ON rr.id = b.return_record_id
         WHERE b.order_line_id = ol.id
      ) back
     WHERE r.state IN ('REQUESTED', 'APPROVED') AND l.quantity > back.recorded AND ol.quantity > back.returned
       AND (${sellerId}::uuid IS NULL OR v.seller_id = ${sellerId}::uuid)`;
  const slices = new Map<string, string[]>();
  for (const row of rows) slices.set(row.sellerId, [...(slices.get(row.sellerId) ?? []), row.sliceId]);
  return slices;
}

/** What these parts of orders have matured by `at`, as in sellerBalances: a debit counts at once, a credit once it is available. */
async function maturedEarnings(client: Tx | Db, sellerId: string, at: Date, sliceIds: string[]): Promise<Record<string, number>> {
  const rows = await client.$queryRaw<{ id: string; matured: bigint }[]>`
    SELECT vendor_order_id AS id, SUM(amount_rwf)::bigint AS matured
      FROM commerce.vendor_ledger_entries
     WHERE seller_id = ${sellerId}::uuid AND vendor_order_id = ANY(${sliceIds}::uuid[]) AND (amount_rwf < 0 OR available_at <= ${at})
     GROUP BY vendor_order_id HAVING SUM(amount_rwf) > 0`;
  return Object.fromEntries(rows.map((row) => [row.id, toRwf(row.matured)]));
}

/**
 * What a shop's open return requests hold back at `at`; heldPart limits it to the balance. Call it with the seller
 * locked to decide on a payout: every step that starts or ends a hold has that lock too.
 */
export async function heldForReturnRequests(client: Tx | Db, sellerId: string, at: Date, awaited?: string[]): Promise<bigint> {
  const waiting = awaited ?? (await awaitedSlices(client, sellerId)).get(sellerId) ?? [];
  if (waiting.length === 0) return 0n;
  // Only their own part of each record, and no payout from before the first of them matured: it says nothing about them.
  const payouts = await client.$queryRaw<{ balanceLeft: bigint; earnings: Record<string, number> }[]>`
    SELECT p.balance_left_rwf AS "balanceLeft", own.earnings
      FROM commerce.vendor_payouts p
     CROSS JOIN LATERAL (
        SELECT COALESCE(jsonb_object_agg(w.id, p.earnings_counted -> w.id) FILTER (WHERE p.earnings_counted -> w.id IS NOT NULL), '{}') AS earnings
          FROM unnest(${waiting}::text[]) AS w(id)
      ) own
     WHERE p.seller_id = ${sellerId}::uuid AND p.state NOT IN ('FAILED', 'CANCELLED') AND p.payout_number IS NOT NULL
       AND p.created_at >= (SELECT MIN(e.available_at) FROM commerce.vendor_ledger_entries e WHERE e.vendor_order_id = ANY(${waiting}::uuid[]) AND e.amount_rwf > 0)
     ORDER BY p.payout_number`;
  const records = payouts.map((payout) => ({ balanceLeft: toRwf(payout.balanceLeft), earnings: payout.earnings }));
  return BigInt(heldEarnings(records, await maturedEarnings(client, sellerId, at, waiting), waiting));
}

/** The orders whose earning has not matured by `at` though a return has charged them already, for mostLeft. */
async function chargedEarly(tx: Tx, sellerId: string, at: Date) {
  const rows = await tx.$queryRaw<{ pending: bigint; charged: bigint }[]>`
    SELECT SUM(amount_rwf) FILTER (WHERE amount_rwf > 0)::bigint AS pending, -SUM(amount_rwf) FILTER (WHERE amount_rwf < 0)::bigint AS charged
      FROM commerce.vendor_ledger_entries
     WHERE vendor_order_id IN (
       SELECT vendor_order_id FROM commerce.vendor_ledger_entries WHERE seller_id = ${sellerId}::uuid AND type = 'EARNING' AND available_at > ${at}
     )
     GROUP BY vendor_order_id HAVING MIN(amount_rwf) < 0`;
  return rows.map((row) => ({ pending: toRwf(row.pending), charged: toRwf(row.charged) }));
}

/** Longer than an order can wait to be named by a request, which is 7 days. */
const RECENT_MS = 30 * 86_400_000;

/**
 * What a payout reserved now records, with the seller locked, when it leaves this much of the matured balance.
 * Earnings nobody can ask a return for any more are left out, so that the record stays small; one that is left out
 * counts as untouched by the payout, so in full.
 */
export async function payoutRecord(tx: Tx, sellerId: string, at: Date, balanceLeftRwf: bigint) {
  const last = await tx.vendorPayout.aggregate({ where: { sellerId }, _max: { payoutNumber: true } });
  const recent = await tx.vendorLedgerEntry.findMany({
    where: { sellerId, type: "EARNING", createdAt: { gt: new Date(at.getTime() - RECENT_MS) } }, select: { vendorOrderId: true },
  });
  const awaited = (await awaitedSlices(tx, sellerId)).get(sellerId) ?? [];
  const sliceIds = [...new Set([...recent.map((entry) => entry.vendorOrderId!), ...awaited])];
  return {
    payoutNumber: (last._max.payoutNumber ?? 0) + 1,
    balanceLeftRwf: BigInt(mostLeft(toRwf(balanceLeftRwf), await chargedEarly(tx, sellerId, at))),
    earningsCounted: (await maturedEarnings(tx, sellerId, at, sliceIds)) satisfies Prisma.InputJsonObject,
  };
}
