import type { ReturnRequestView } from "@/modules/returns/requests";
import type { PillTone } from "./marketplace-labels";

// The words of Staff → Returns (Phase 2 M4b, DR-203). Plain module, checked in tests/unit/phase2-m4b-return-screens.test.ts.

type RequestState = ReturnRequestView["state"];
type ReturnReason = ReturnRequestView["reason"];

/** The filters of the queue: the open requests first, because those are the work. */
export const RETURN_TABS = ["OPEN", "REQUESTED", "APPROVED", "COMPLETED", "DECLINED", "CANCELLED"] as const satisfies readonly ("OPEN" | RequestState)[];
export type ReturnTab = (typeof RETURN_TABS)[number];

export const RETURN_TAB_LABEL: Record<ReturnTab, string> = {
  OPEN: "Open",
  REQUESTED: "Waiting for an answer",
  APPROVED: "Approved",
  COMPLETED: "Completed",
  DECLINED: "Not accepted",
  CANCELLED: "Cancelled",
};
export const RETURN_TAB_EMPTY: Record<ReturnTab, string> = {
  OPEN: "No return request is open.",
  REQUESTED: "No return request waits for an answer.",
  APPROVED: "No approved return is still to be recorded.",
  COMPLETED: "No return request is completed yet.",
  DECLINED: "No return request was declined or closed.",
  CANCELLED: "No shopper has cancelled a return request.",
};

export const RETURN_STATE_TONE: Record<RequestState, PillTone> = {
  REQUESTED: "warn", APPROVED: "ok", COMPLETED: "ok", DECLINED: "danger", CANCELLED: "plain",
};

export const RETURN_REASON_LABEL: Record<ReturnReason, string> = {
  CHANGE_OF_MIND: "Change of mind",
  FAULTY: "Faulty",
  DAMAGED: "Damaged",
  WRONG_ITEM: "Wrong item",
  EXPIRED: "Expired",
};

export const isOpenRequest = (state: string) => state === "REQUESTED" || state === "APPROVED";

export type RecordGroup = { label: string; lineIds: string[] };

/**
 * The returns that the units still to be recorded take. A return has one destination for its goods, and only a shop's
 * goods go back to the shop, so a request with BeautyBOX and shop items takes two.
 */
export function recordGroups(lines: readonly { orderLineId: string; sellerType: "FIRST_PARTY" | "THIRD_PARTY" }[]): RecordGroup[] {
  const of = (type: "FIRST_PARTY" | "THIRD_PARTY") => lines.filter((line) => line.sellerType === type).map((line) => line.orderLineId);
  const [own, shops] = [of("FIRST_PARTY"), of("THIRD_PARTY")];
  if (own.length && shops.length) {
    return [{ label: "Record this return: BeautyBOX items", lineIds: own }, { label: "Record this return: shop items", lineIds: shops }];
  }
  return lines.length ? [{ label: "Record this return", lineIds: lines.map((line) => line.orderLineId) }] : [];
}
