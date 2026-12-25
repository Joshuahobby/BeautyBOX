import type { ReturnReason } from "@/generated/prisma/client";

// The return policy approved by the founder on 20 December 2026 (DR-172), the same for every
// shop: 7 days from the server-confirmed delivery; a change of mind only for an unopened,
// sealed item; an opened item only when it is faulty, damaged, wrong or expired. Pure: the
// caller passes the server clock and the delivery confirmation time.

/**
 * 7 days, counted from the server clock at delivery confirmation (never the staff-entered time),
 * except for orders delivered before that time was recorded (see returnWindowStart).
 */
export const RETURN_WINDOW_HOURS = 168;

const HOUR_MS = 3_600_000;

/** The last moment to ask for a return. */
export const returnDeadline = (windowStart: Date): Date => new Date(windowStart.getTime() + RETURN_WINDOW_HOURS * HOUR_MS);

/** The states of a shopper's return request (DR-203). The last three are final. */
export const RETURN_REQUEST_STATES = ["REQUESTED", "APPROVED", "COMPLETED", "DECLINED", "CANCELLED"] as const;
export type ReturnRequestState = (typeof RETURN_REQUEST_STATES)[number];
/** An open request reserves its units, holds back the shop's earnings and keeps the 7 days. */
export const OPEN_RETURN_REQUEST_STATES: ReturnRequestState[] = ["REQUESTED", "APPROVED"];
export const isOpenReturnRequest = (state: string): boolean => (OPEN_RETURN_REQUEST_STATES as string[]).includes(state);

/**
 * When the return window starts (ruling R19): the server-confirmed delivery time, or, for an
 * order delivered before the M0 build of 15 December 2026 (no confirmed time), the recorded
 * delivery time. null when neither exists: nothing can be returned yet.
 */
export function returnWindowStart(fulfillment: { deliveredConfirmedAt: Date | null; deliveredAt: Date | null } | null): Date | null {
  return fulfillment?.deliveredConfirmedAt ?? fulfillment?.deliveredAt ?? null;
}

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
