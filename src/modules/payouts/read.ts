import "server-only";
import { Prisma, type PayoutState } from "@/generated/prisma/client";
import { awaitedSlices, heldForReturnRequests, heldPart } from "@/modules/returns/holds";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf, toSignedRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { OUTSTANDING, type PayoutView } from "./payouts";

// Payouts as the Staff -> Finance queue reads them (Phase 2 M3b-1, contract CC-54).
//
// A payout is shown with the destination as it was masked when the payout was reserved. The
// encrypted destination snapshot is never selected here, so it cannot reach a response.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;

/** A payout as JSON: amounts as whole RWF numbers, times as ISO strings. */
export type PayoutJson = Omit<PayoutView, "amountRwf" | "approvedAt" | "resolvedAt" | "createdAt"> & {
  amountRwf: number;
  approvedAt: string | null;
  resolvedAt: string | null;
  createdAt: string;
};

export type StaffPayoutItem = PayoutJson & { sellerName: string };
export type StaffPayoutPage = { items: StaffPayoutItem[]; nextCursor: string | null };

/** PayoutView holds a bigint and dates; a JSON response needs neither. */
export function payoutJson(view: PayoutView): PayoutJson {
  return {
    id: view.id,
    sellerId: view.sellerId,
    state: view.state,
    adapter: view.adapter,
    amountRwf: toRwf(view.amountRwf),
    destinationVersion: view.destinationVersion,
    destinationMasked: view.destinationMasked,
    createdByStaffId: view.createdByStaffId,
    approvedByStaffId: view.approvedByStaffId,
    soloApprovalNote: view.soloApprovalNote,
    approvedAt: view.approvedAt ? view.approvedAt.toISOString() : null,
    providerReference: view.providerReference,
    failureNote: view.failureNote,
    resolvedAt: view.resolvedAt ? view.resolvedAt.toISOString() : null,
    version: view.version,
    createdAt: view.createdAt.toISOString(),
  };
}

// Everything a PayoutView has, and the shop's name. Never destinationSnapshotEncrypted.
const SELECT = {
  id: true, sellerId: true, state: true, adapter: true, amountRwf: true, destinationVersion: true, destinationMasked: true,
  createdByStaffId: true, approvedByStaffId: true, soloApprovalNote: true, approvedAt: true, providerReference: true,
  failureNote: true, resolvedAt: true, version: true, createdAt: true,
  seller: { select: { name: true } },
} as const;

/** Payouts, newest first; optionally one state or one shop. Needs payouts.read or payouts.execute. */
export async function listStaffPayouts(
  staff: StaffIdentity,
  query: { state?: PayoutState; sellerId?: string; cursor?: string | null; limit?: number } = {},
): Promise<StaffPayoutPage> {
  if (!can(staff.role, "payouts.read") && !can(staff.role, "payouts.execute")) {
    throw new DomainError("FORBIDDEN", "Only Finance or an administrator can view payouts.");
  }
  const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
  const cursor = query.cursor ?? null;
  if (cursor && !UUID.test(cursor)) throw notFound();
  if (query.sellerId && !UUID.test(query.sellerId)) throw notFound();
  const anchor = cursor ? await db().vendorPayout.findUnique({ where: { id: cursor }, select: { createdAt: true } }) : null;
  if (cursor && !anchor) throw notFound();
  const rows = await db().vendorPayout.findMany({
    where: {
      ...(query.state ? { state: query.state } : {}),
      ...(query.sellerId ? { sellerId: query.sellerId } : {}),
      ...(anchor && cursor ? { OR: [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: cursor } }] } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
    select: SELECT,
  });
  const items = rows.slice(0, limit).map(({ seller, ...payout }) => ({ ...payoutJson(payout), sellerName: seller.name }));
  return { items, nextCursor: rows.length > limit ? items[limit - 1]!.id : null };
}

/** A shop Finance may pay, with what it is owed now (Staff -> Finance, M3b-2). */
export type PayoutEligibleSeller = {
  sellerId: string;
  sellerName: string;
  /** May be negative: the shop owes BeautyBOX. */
  maturedRwf: number;
  pendingRwf: number;
  totalRwf: number;
  /** The part of the matured balance that open return requests hold back (DR-203). */
  heldForReturnsRwf: number;
  payoutHoldActive: boolean;
  fastPayoutEnabled: boolean;
  negativeBalanceSince: string | null;
  payoutMethod: string | null;
  payoutDestinationMasked: string | null;
  payoutDestinationVersion: number;
  payoutDestinationVerifiedAt: string | null;
  hasOutstandingPayout: boolean;
  /** The owner closed the shop (DR-215). Its balance is paid out in full, with no minimum. */
  shopClosed: boolean;
};

const MAX_ELIGIBLE_SELLERS = 100;

/**
 * Approved and closed marketplace shops with their balances, the largest matured balance first, then by
 * name. A closed shop stays here for as long as it has a balance to pay out. Needs payouts.read or payouts.execute. The destination is shown masked only: the
 * encrypted destination column is not in this query.
 */
export async function listPayoutEligibleSellers(staff: StaffIdentity): Promise<PayoutEligibleSeller[]> {
  if (!can(staff.role, "payouts.read") && !can(staff.role, "payouts.execute")) {
    throw new DomainError("FORBIDDEN", "Only Finance or an administrator can view payouts.");
  }
  const at = now();
  // Literals, as in findOutstandingPayout, so the partial index vendor_payouts_one_outstanding_per_seller can be used.
  const outstanding = Prisma.raw(OUTSTANDING.map((state) => `'${state}'`).join(", "));
  // The same sums as sellerBalances (ledger.ts): a debit counts at once, a credit once it is available.
  const rows = await db().$queryRaw<{
    id: string; name: string; status: string; payout_hold_active: boolean; fast_payout_enabled: boolean; negative_balance_since: Date | null;
    payout_method: string | null; payout_destination_masked: string | null; payout_destination_version: number;
    payout_destination_verified_at: Date | null; matured: bigint; total: bigint; has_outstanding: boolean;
  }[]>`
    SELECT s.id, s.name, s.status, s.payout_hold_active, s.fast_payout_enabled, s.negative_balance_since, s.payout_method,
           s.payout_destination_masked, s.payout_destination_version, s.payout_destination_verified_at,
           COALESCE(b.matured, 0)::bigint AS matured, COALESCE(b.total, 0)::bigint AS total,
           EXISTS (SELECT 1 FROM commerce.vendor_payouts p WHERE p.seller_id = s.id AND p.state IN (${outstanding})) AS has_outstanding
      FROM commerce.sellers s
      LEFT JOIN LATERAL (
        SELECT SUM(e.amount_rwf) FILTER (WHERE e.amount_rwf < 0 OR e.available_at <= ${at}) AS matured, SUM(e.amount_rwf) AS total
          FROM commerce.vendor_ledger_entries e
         WHERE e.seller_id = s.id
      ) b ON true
     WHERE s.type = 'THIRD_PARTY'
       AND (s.status = 'APPROVED'
         -- A closed shop stays in the list only while there is something to settle.
         OR (s.status = 'CLOSED' AND (COALESCE(b.total, 0) <> 0
           OR EXISTS (SELECT 1 FROM commerce.vendor_payouts p WHERE p.seller_id = s.id AND p.state IN (${outstanding})))))
     ORDER BY COALESCE(b.matured, 0) DESC, lower(s.name) ASC, s.id ASC
     LIMIT ${MAX_ELIGIBLE_SELLERS}`;
  // One query for the open requests of all shops, then only the shops that have one, one after the other.
  const awaited = await awaitedSlices(db());
  const held = new Map<string, bigint>();
  for (const { id, matured } of rows) {
    const slices = awaited.get(id);
    if (slices && matured > 0n) held.set(id, heldPart(matured, await heldForReturnRequests(db(), id, at, slices)));
  }
  return rows.map((row) => ({
    sellerId: row.id,
    sellerName: row.name,
    maturedRwf: toSignedRwf(row.matured),
    pendingRwf: toSignedRwf(row.total - row.matured),
    totalRwf: toSignedRwf(row.total),
    heldForReturnsRwf: toRwf(held.get(row.id) ?? 0n),
    payoutHoldActive: row.payout_hold_active,
    fastPayoutEnabled: row.fast_payout_enabled,
    negativeBalanceSince: row.negative_balance_since ? row.negative_balance_since.toISOString() : null,
    payoutMethod: row.payout_method,
    payoutDestinationMasked: row.payout_destination_masked,
    payoutDestinationVersion: row.payout_destination_version,
    payoutDestinationVerifiedAt: row.payout_destination_verified_at ? row.payout_destination_verified_at.toISOString() : null,
    hasOutstandingPayout: row.has_outstanding,
    shopClosed: row.status === "CLOSED",
  }));
}
