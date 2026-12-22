import "server-only";
import type { PayoutState } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { DomainError, notFound } from "@/modules/shared/errors";
import { toRwf } from "@/modules/shared/money";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { PayoutView } from "./payouts";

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
