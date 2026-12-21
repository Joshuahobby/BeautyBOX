import type { PayoutAdapter } from "@/generated/prisma/client";

// How an approved payout reaches the seller (Phase 2 M3a, DR-158). Only MANUAL_FINANCE is
// switched on: Finance sends the money by hand and records the result with resolvePayout.
// PAWAPAY_PAYOUT exists in the schema for later and never moves money in M3a.

export const AUTOMATIC_PAYOUTS_OFF_NOTE = "Automatic payouts are not switched on";

export type AdapterOutcome =
  | { kind: "AWAITING_MANUAL_TRANSFER" }
  | { kind: "NEEDS_REVIEW"; note: string };

/** What the execute job does for an approved payout of this adapter. Pure: it never touches the provider. */
export function adapterOutcome(adapter: PayoutAdapter): AdapterOutcome {
  if (adapter === "MANUAL_FINANCE") return { kind: "AWAITING_MANUAL_TRANSFER" };
  return { kind: "NEEDS_REVIEW", note: AUTOMATIC_PAYOUTS_OFF_NOTE };
}
