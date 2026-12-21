import type { ReturnReason } from "@/generated/prisma/client";

// The return policy approved by the founder on 20 December 2026 (DR-172), the same for every
// shop: 7 days from the server-confirmed delivery; a change of mind only for an unopened,
// sealed item; an opened item only when it is faulty, damaged, wrong or expired. Pure: the
// caller passes the server clock and the delivery confirmation time.

/** 7 days, counted from the server clock at delivery confirmation (never the staff-entered time). */
export const RETURN_WINDOW_HOURS = 168;

const HOUR_MS = 3_600_000;

export type ReturnPolicyRefusal = "OUTSIDE_WINDOW" | "NOT_SEALED" | "NOT_DELIVERED";

export function canReturn(input: {
  reason: ReturnReason;
  sealed: boolean;
  deliveredConfirmedAt: Date | null;
  at: Date;
}): { ok: true } | { ok: false; code: ReturnPolicyRefusal } {
  if (input.deliveredConfirmedAt === null) return { ok: false, code: "NOT_DELIVERED" };
  if (input.at.getTime() - input.deliveredConfirmedAt.getTime() > RETURN_WINDOW_HOURS * HOUR_MS) return { ok: false, code: "OUTSIDE_WINDOW" };
  if (input.reason === "CHANGE_OF_MIND" && !input.sealed) return { ok: false, code: "NOT_SEALED" };
  return { ok: true };
}
