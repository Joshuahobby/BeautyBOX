import "server-only";
import type { LedgerEntryType, PayoutState } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { FAST_PAYOUT_OWED_LIMIT_MS, sellerBalances } from "@/modules/ledger/ledger";
import { heldForReturnRequests, heldPart } from "@/modules/returns/holds";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { toRwf, toSignedRwf } from "@/modules/shared/money";
import type { VendorContext } from "@/modules/vendors/identity";

// A shop's own money (Phase 2 M3b-2, contract CC-55): what BeautyBOX owes it, what is still held,
// its latest ledger entries and its latest payouts.
//
// Every read is scoped by one seller id, which the caller takes from the session: the signed-in shop's, or an
// earlier, closed shop of the same sign-in (vendorMoneyReader, DR-223). No parameter here selects another shop.
//
// Zero leak. A ledger entry is shown with its own slice's reference only: never the shopper's
// order id, totals, recipient or address, and never who at BeautyBOX wrote it. A payout is shown
// with the destination as it was masked when the payout was reserved. Neither the shop's
// encrypted payout destination nor a payout's encrypted destination snapshot is selected here.

const RECENT_ENTRIES = 50;
const RECENT_PAYOUTS = 20;

export type VendorMoney = {
  /** Whole RWF. Matured and total may be negative: the shop owes BeautyBOX. */
  balances: { maturedRwf: number; pendingRwf: number; totalRwf: number };
  /** The part of the matured balance that waits for open return requests (DR-203). Never says which order or why. */
  heldForReturnsRwf: number;
  /** Finance has paused payouts to this shop. */
  payoutHoldActive: boolean;
  fastPayoutEnabled: boolean;
  /** How long a new earning is held before it can be paid out, in hours (DR-171). */
  holdHours: number;
  negativeBalanceSince: string | null;
  payoutDestination: { method: string; destinationMasked: string; accountHolderName: string; verifiedAt: string | null } | null;
  /** The newest 50 ledger entries. A debit is a negative amount. */
  recentEntries: {
    id: string;
    type: LedgerEntryType;
    amountRwf: number;
    availableAt: string;
    createdAt: string;
    /** The shop's own order reference the entry belongs to, when it belongs to one. */
    orderReference: string | null;
    note: string | null;
  }[];
  /** The newest 20 payouts. */
  recentPayouts: {
    id: string;
    state: PayoutState;
    amountRwf: number;
    destinationMasked: string;
    providerReference: string | null;
    failureNote: string | null;
    createdAt: string;
    resolvedAt: string | null;
  }[];
};

export async function getVendorMoney(ctx: Pick<VendorContext, "sellerId">): Promise<VendorMoney> {
  const client = db();
  const at = now();
  const [seller, settings, balances, held, entries, payouts] = await Promise.all([
    client.seller.findUniqueOrThrow({
      where: { id: ctx.sellerId },
      // The masked destination only. payoutDestinationEncrypted is never selected.
      select: {
        payoutHoldActive: true, fastPayoutEnabled: true, negativeBalanceSince: true, payoutMethod: true,
        payoutDestinationMasked: true, payoutAccountHolderName: true, payoutDestinationVerifiedAt: true,
      },
    }),
    currentSettings(client),
    sellerBalances(client, ctx.sellerId, at),
    heldForReturnRequests(client, ctx.sellerId, at),
    client.vendorLedgerEntry.findMany({
      where: { sellerId: ctx.sellerId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECENT_ENTRIES,
      // Joined to the shop's own slice for its reference only: never the shopper's order.
      select: { id: true, type: true, amountRwf: true, availableAt: true, createdAt: true, note: true, vendorOrder: { select: { reference: true } } },
    }),
    client.vendorPayout.findMany({
      where: { sellerId: ctx.sellerId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: RECENT_PAYOUTS,
      // Never destinationSnapshotEncrypted.
      select: { id: true, state: true, amountRwf: true, destinationMasked: true, providerReference: true, failureNote: true, createdAt: true, resolvedAt: true },
    }),
  ]);
  // The rule of holdHoursFor (ledger.ts), read without its side effect: the shorter hold only while
  // "Faster payout" is on and the shop has not owed money for more than 14 days.
  const owedTooLong = seller.negativeBalanceSince !== null && at.getTime() - seller.negativeBalanceSince.getTime() > FAST_PAYOUT_OWED_LIMIT_MS;
  const holdHours = seller.fastPayoutEnabled && !owedTooLong ? settings.trustedPayoutHoldHours : settings.newVendorPayoutHoldHours;
  const hasDestination = seller.payoutMethod && seller.payoutDestinationMasked && seller.payoutAccountHolderName;
  return {
    balances: {
      maturedRwf: toSignedRwf(balances.maturedRwf),
      pendingRwf: toSignedRwf(balances.pendingRwf),
      totalRwf: toSignedRwf(balances.totalRwf),
    },
    heldForReturnsRwf: toRwf(heldPart(balances.maturedRwf, held)),
    payoutHoldActive: seller.payoutHoldActive,
    fastPayoutEnabled: seller.fastPayoutEnabled,
    holdHours,
    negativeBalanceSince: seller.negativeBalanceSince?.toISOString() ?? null,
    payoutDestination: hasDestination
      ? {
          method: seller.payoutMethod!,
          destinationMasked: seller.payoutDestinationMasked!,
          accountHolderName: seller.payoutAccountHolderName!,
          verifiedAt: seller.payoutDestinationVerifiedAt?.toISOString() ?? null,
        }
      : null,
    recentEntries: entries.map((entry) => ({
      id: entry.id,
      type: entry.type,
      amountRwf: toSignedRwf(entry.amountRwf),
      availableAt: entry.availableAt.toISOString(),
      createdAt: entry.createdAt.toISOString(),
      orderReference: entry.vendorOrder?.reference ?? null,
      note: entry.note,
    })),
    recentPayouts: payouts.map((payout) => ({
      id: payout.id,
      state: payout.state,
      amountRwf: toRwf(payout.amountRwf),
      destinationMasked: payout.destinationMasked,
      providerReference: payout.providerReference,
      failureNote: payout.failureNote,
      createdAt: payout.createdAt.toISOString(),
      resolvedAt: payout.resolvedAt?.toISOString() ?? null,
    })),
  };
}
