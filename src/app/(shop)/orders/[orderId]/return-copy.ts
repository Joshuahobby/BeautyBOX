import type { StatusPill } from "@/components/shop/marketplace";
import { formatRwf } from "@/modules/shared/money";
import type { RefundNews, ReturnOptions, ReturnRequestView } from "@/modules/returns/requests";

// The words and the sums of a shopper's returns (Phase 2 M4b, DR-203). Every sentence here is in the text the
// founder approved on 25 December 2026 (DR-206), except the two about money we have paid directly, which wait for
// approval (DR-208): ask before changing one.

export const RETURN_COPY = {
  title: "Returns",
  ask: "Ask for a return",
  asked: "We'll review your request and write to you. Please keep the item and its packaging.",
  approved: "We'll contact you to arrange collection. Please keep the item and its packaging.",
  received: "We have your request",
  cancelled: "You cancelled this request.",
  confirmLater: "We confirm the amount after we check the items.",
  opened: "After a change of mind we take back only an unopened, sealed item.",
  openedHelp: "If something is wrong with it, go back and choose that reason. If you are not sure, ask us.",
  nothingLeft: "There is nothing else to return in this order.",
  limit: (times: number) => `You have asked for a return ${times} times for this order. Please contact BeautyBOX if you still want to return something.`,
  until: (when: string) => `You can ask for a return until ${when}.`,
  late: (when: string) => `The last day to ask for a return of this order was ${when}.`,
  lateHelp: "If something is wrong with an item, we can still help you.",
} as const;

export type ReturnReason = ReturnRequestView["reason"];

const REASONS: Record<ReturnReason, string> = {
  CHANGE_OF_MIND: "I changed my mind",
  FAULTY: "It is faulty",
  DAMAGED: "It is damaged",
  WRONG_ITEM: "It is the wrong item",
  EXPIRED: "It has expired",
};
export const RETURN_REASONS = Object.keys(REASONS) as ReturnReason[];
export const reasonText = (reason: string): string => REASONS[reason as ReturnReason] ?? reason;
export const detailsLabel = (reason: ReturnReason): string => (reason === "CHANGE_OF_MIND" ? "Anything we should know?" : "What is wrong with it?");

// ---- What it would give back ----

export type Estimate = NonNullable<ReturnRequestView["estimate"]>;

/** What the server will say for these units and this reason: its own value of each unit, and the fees it gave. */
export function estimateFor(
  options: { lines: Pick<ReturnOptions["lines"][number], "orderLineId" | "valueRwf">[]; deliveryRefundRwf: number; maxCollectionFeeRwf: number },
  units: Record<string, number>, reason: ReturnReason,
): Estimate {
  const itemsRwf = options.lines.reduce((sum, line) => sum + (line.valueRwf[(units[line.orderLineId] ?? 0) - 1] ?? 0), 0);
  if (reason === "CHANGE_OF_MIND") {
    return { itemsRwf, deliveryRefundRwf: 0, maxCollectionFeeRwf: options.maxCollectionFeeRwf, minRefundRwf: Math.max(0, itemsRwf - options.maxCollectionFeeRwf), maxRefundRwf: itemsRwf };
  }
  const refund = itemsRwf + options.deliveryRefundRwf;
  return { itemsRwf, deliveryRefundRwf: options.deliveryRefundRwf, maxCollectionFeeRwf: 0, minRefundRwf: refund, maxRefundRwf: refund };
}

/** null when there is nothing to give back: nobody is told of a refund of RWF 0. */
export const estimateText = ({ minRefundRwf, maxRefundRwf }: Pick<Estimate, "minRefundRwf" | "maxRefundRwf">): string | null =>
  maxRefundRwf === 0 ? null : `Estimated refund ${minRefundRwf === maxRefundRwf ? "" : `${formatRwf(minRefundRwf)} to `}${formatRwf(maxRefundRwf)}`;

// ---- Whether the shopper can ask ----

export type AskNotice = "ASK" | "LATE" | "LIMIT" | "NOTHING_LEFT" | "NONE";

export function askNotice(
  options: { canAsk: boolean; askBy: string | null; requests: readonly unknown[] }, now: { enabled: boolean; at: Date; maxRequests: number },
): AskNotice {
  if (!now.enabled || options.askBy === null) return "NONE";
  if (options.canAsk) return "ASK";
  if (Date.parse(options.askBy) < now.at.getTime()) return "LATE";
  return options.requests.length >= now.maxRequests ? "LIMIT" : "NOTHING_LEFT";
}

// ---- A request ----

export function requestPill(
  { state, lines }: Pick<ReturnRequestView, "state"> & { lines: Pick<ReturnRequestView["lines"][number], "recordedQuantity">[] },
): StatusPill {
  switch (state) {
    case "REQUESTED": return { tone: "pending", icon: "clock", label: "Waiting for our answer" };
    case "APPROVED": return { tone: "packed", icon: "package", label: "Approved" };
    case "COMPLETED": return { tone: "delivered", icon: "check", label: "Finished" };
    case "DECLINED": return { tone: "pending", icon: "alert", label: lines.some((line) => line.recordedQuantity > 0) ? "Closed" : "Not accepted" };
    case "CANCELLED": return { tone: "packed", icon: "x", label: "Cancelled" };
  }
}

const NO_REFUND: RefundNews = { checking: false, approved: false, direct: false, directPaid: false };
const underRefunds = "shows under Refunds once it is approved.";

/** About the refund of what we received: where to look for it, and never how much, which Finance decides (RF-17). */
function refundText({ checking, approved, direct, directPaid }: RefundNews, what: string, waiting: string): string {
  if (!checking && !approved) return directPaid ? `We have paid ${what} to you directly, so it does not show under Refunds.` : `We pay ${what} to you directly, so it does not show under Refunds. We will contact you about it.`;
  const shown = checking && approved ? `We are still checking a part of your refund. It ${underRefunds}`
    : checking ? waiting
      : `See ${what} under Refunds.`;
  if (directPaid) return `${shown} We have paid a part of it to you directly.`;
  return direct ? `${shown} We pay a part of it to you directly, and will contact you about that part.` : shown;
}

/** What happens next, or how it ended. null when our own message to the shopper says it. */
export function requestText(state: ReturnRequestView["state"], news: RefundNews = NO_REFUND): string | null {
  const refunded = news.checking || news.approved || news.direct;
  const [part, received] = ["the refund for that part", "the refund for the part we received"];
  switch (state) {
    case "REQUESTED":
    case "APPROVED": return refunded ? `We have received a part of this return. ${refundText(news, part, `The refund for that part ${underRefunds}`)}`
      : state === "APPROVED" ? RETURN_COPY.approved : RETURN_COPY.asked;
    case "COMPLETED": return `We have received your return. ${refunded ? refundText(news, "your refund", `We are now checking your refund. It ${underRefunds}`) : "There is no refund for it."}`;
    case "DECLINED": return refunded ? `We have closed this return. ${refundText(news, received, `The refund for the part we received ${underRefunds}`)}` : null;
    case "CANCELLED": return RETURN_COPY.cancelled;
  }
}
