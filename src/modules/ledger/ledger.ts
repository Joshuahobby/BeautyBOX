import "server-only";
import type { LedgerEntryType, Seller, SettingsVersion, VendorLedgerEntry } from "@/generated/prisma/client";
import type { Tx } from "@/server/db";
import { SYSTEM_ACTOR, audit } from "@/modules/audit/audit";
import { now } from "@/modules/shared/clock";
import type { SignedRwf } from "@/modules/shared/money-split";

// The seller ledger (Phase 2 M3a, spec §4.3.E). Append-only: credits are positive, debits
// negative, and each entry has a dedupe key that names what it pays for, so posting the same
// fact twice writes it once. Only THIRD_PARTY sellers have a ledger; BeautyBOX's own sales
// never post here (the database trigger vendor_ledger_tenant_guard enforces it too).
//
// postLedgerEntry takes the seller's row lock itself before it reads the balance, so the
// negative_balance_since update cannot race another posting. Commands that post for several
// sellers still lock them all first with lockSellers (ASC, DR-011); taking a lock this
// transaction already holds again is a no-op.

export type LedgerEntryInput = {
  sellerId: string;
  type: LedgerEntryType;
  amountRwf: SignedRwf;
  availableAt: Date;
  dedupeKey: string;
  vendorOrderId?: string;
  returnRecordId?: string;
  vendorPayoutId?: string;
  note?: string;
  createdByStaffId?: string;
};

export type SellerBalances = { maturedRwf: SignedRwf; pendingRwf: SignedRwf; totalRwf: SignedRwf };

/** A seller loses "Faster payout" once it has owed BeautyBOX money for longer than this (DR-171). */
export const FAST_PAYOUT_OWED_LIMIT_MS = 14 * 24 * 3_600_000;

/**
 * Posts one ledger entry, idempotent on `dedupeKey`: a replay returns `{ created: false }`
 * and writes nothing. A replay whose seller, type, amount or links (vendor order, return,
 * payout) differ from the stored entry is a bug and throws. A zero amount is never written.
 * The seller row is locked first (`FOR UPDATE`, sellers' place in DR-011). After a new
 * entry, the seller's `negativeBalanceSince` is set when the total balance went below 0 and
 * cleared when it is back to 0 or more.
 */
export async function postLedgerEntry(tx: Tx, input: LedgerEntryInput): Promise<{ created: boolean }> {
  if (input.amountRwf === 0n) return { created: false };
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM commerce.sellers WHERE id = ${input.sellerId}::uuid FOR UPDATE`;
  if (locked.length === 0) throw new Error(`Seller ${input.sellerId} does not exist.`);
  const seller = await tx.seller.findUniqueOrThrow({ where: { id: input.sellerId }, select: { type: true, negativeBalanceSince: true } });
  if (seller.type !== "THIRD_PARTY") throw new Error("Ledger entries are for third-party sellers only.");

  // Checked before the insert, so a reused key is reported as such and not as a trigger error.
  const existing = await tx.vendorLedgerEntry.findUnique({ where: { dedupeKey: input.dedupeKey } });
  if (existing) return assertReplay(existing, input);
  const { count } = await tx.vendorLedgerEntry.createMany({
    data: [{
      sellerId: input.sellerId,
      type: input.type,
      amountRwf: input.amountRwf,
      availableAt: input.availableAt,
      dedupeKey: input.dedupeKey,
      vendorOrderId: input.vendorOrderId ?? null,
      returnRecordId: input.returnRecordId ?? null,
      vendorPayoutId: input.vendorPayoutId ?? null,
      note: input.note ?? null,
      createdByStaffId: input.createdByStaffId ?? null,
      createdAt: now(),
    }],
    skipDuplicates: true,
  });
  // Another seller's transaction took the same key meanwhile.
  if (count === 0) return assertReplay(await tx.vendorLedgerEntry.findUniqueOrThrow({ where: { dedupeKey: input.dedupeKey } }), input);

  const { totalRwf } = await sellerBalances(tx, input.sellerId);
  if (totalRwf < 0n && seller.negativeBalanceSince === null) {
    await tx.seller.update({ where: { id: input.sellerId }, data: { negativeBalanceSince: now() } });
  } else if (totalRwf >= 0n && seller.negativeBalanceSince !== null) {
    await tx.seller.update({ where: { id: input.sellerId }, data: { negativeBalanceSince: null } });
  }
  return { created: true };
}

/** A stored entry with the same dedupe key must be the same fact: same seller, type, amount and links. */
function assertReplay(stored: VendorLedgerEntry, input: LedgerEntryInput): { created: false } {
  const same =
    stored.sellerId === input.sellerId &&
    stored.type === input.type &&
    stored.amountRwf === input.amountRwf &&
    stored.vendorOrderId === (input.vendorOrderId ?? null) &&
    stored.returnRecordId === (input.returnRecordId ?? null) &&
    stored.vendorPayoutId === (input.vendorPayoutId ?? null);
  if (!same) throw new Error(`Ledger dedupe key ${input.dedupeKey} is already used by a different entry.`);
  return { created: false };
}

/**
 * The seller's balances at `at`. Matured: every credit available by then plus every debit
 * (a debit counts at once). Pending: credits still held. Total: everything.
 */
export async function sellerBalances(tx: Tx, sellerId: string, at: Date = now()): Promise<SellerBalances> {
  const rows = await tx.$queryRaw<{ matured: bigint; total: bigint }[]>`
    SELECT COALESCE(SUM(amount_rwf) FILTER (WHERE amount_rwf < 0 OR available_at <= ${at}), 0)::bigint AS matured,
           COALESCE(SUM(amount_rwf), 0)::bigint AS total
      FROM commerce.vendor_ledger_entries
     WHERE seller_id = ${sellerId}::uuid`;
  const { matured, total } = rows[0]!;
  return { maturedRwf: matured, pendingRwf: total - matured, totalRwf: total };
}

/**
 * The payout hold, in hours, for a seller's earning confirmed at `at` (DR-171): the trusted
 * 48 h only while "Faster payout" is on and the seller has not owed money for more than 14
 * days; otherwise the new-shop 168 h. When the 14 days have passed, "Faster payout" is
 * switched off here and the removal is audited. Call it with the seller row locked.
 */
export async function holdHoursFor(
  tx: Tx,
  seller: Pick<Seller, "id" | "fastPayoutEnabled" | "negativeBalanceSince">,
  settings: Pick<SettingsVersion, "trustedPayoutHoldHours" | "newVendorPayoutHoldHours">,
  at: Date,
): Promise<number> {
  if (!seller.fastPayoutEnabled) return settings.newVendorPayoutHoldHours;
  const owedTooLong = seller.negativeBalanceSince !== null && at.getTime() - seller.negativeBalanceSince.getTime() > FAST_PAYOUT_OWED_LIMIT_MS;
  if (!owedTooLong) return settings.trustedPayoutHoldHours;
  await tx.seller.update({ where: { id: seller.id }, data: { fastPayoutEnabled: false, version: { increment: 1 } } });
  await audit(tx, {
    actor: SYSTEM_ACTOR,
    entityType: "seller",
    entityId: seller.id,
    action: "SELLER_FAST_PAYOUT_REMOVED",
    before: { fastPayoutEnabled: true, negativeBalanceSince: seller.negativeBalanceSince!.toISOString() },
    after: { fastPayoutEnabled: false },
    reason: "Owed BeautyBOX money for more than 14 days",
  });
  return settings.newVendorPayoutHoldHours;
}
