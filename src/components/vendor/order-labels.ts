import { formatRwf } from "@/modules/shared/money";

// The seller's Orders screens (Phase 2 M3b-2): their wording, and the rules that decide what a screen
// offers. Plain module, no browser or server code, so every line is checked in
// tests/unit/phase2-m3b2-vendor-ui.test.ts. Internal codes never reach people. Wording for the
// founder to adjust here.

type Tone = "ok" | "warn" | "danger" | "plain";

/** Where one of the shop's orders stands. Always shown with an icon (OrderStatePill). */
export const ORDER_STATE_LABEL: Record<string, string> = {
  PAID_PENDING_ACCEPT: "Waiting for you to accept",
  ACCEPTED: "Accepted",
  READY_FOR_PICKUP: "Ready for rider",
  PICKED_UP: "Collected by rider",
  IN_TRANSIT: "On the way to the shopper",
  DELIVERED: "Delivered",
  CANCELLED_BEFORE_PICKUP: "Cancelled",
  ON_HOLD: "On hold with BeautyBOX",
};

/** Green is kept for a finished delivery (DESIGN.md: success only for a completed event). */
export const ORDER_STATE_TONE: Record<string, Tone> = {
  PAID_PENDING_ACCEPT: "warn",
  ACCEPTED: "plain",
  READY_FOR_PICKUP: "plain",
  PICKED_UP: "plain",
  IN_TRANSIT: "plain",
  DELIVERED: "ok",
  CANCELLED_BEFORE_PICKUP: "danger",
  ON_HOLD: "warn",
};

export const orderStateLabel = (state: string) => ORDER_STATE_LABEL[state] ?? "Being updated";

/** The filters above the list, in order. `state` is what GET /vendor/orders is asked for. */
export const ORDER_FILTERS = [
  { id: "all", label: "All", state: null },
  { id: "waiting", label: "Waiting", state: "PAID_PENDING_ACCEPT" },
  { id: "accepted", label: "Accepted", state: "ACCEPTED" },
  { id: "ready", label: "Ready", state: "READY_FOR_PICKUP" },
  { id: "collected", label: "Collected", state: "PICKED_UP" },
  { id: "delivered", label: "Delivered", state: "DELIVERED" },
  { id: "cancelled", label: "Cancelled", state: "CANCELLED_BEFORE_PICKUP" },
] as const;

export type OrderFilterId = (typeof ORDER_FILTERS)[number]["id"];

/** The rider's pickup at the shop. */
export const STOP_STATE_LABEL: Record<string, string> = {
  PENDING_PACK: "Waiting for you to pack",
  READY_FOR_PICKUP: "Packed and waiting for the rider",
  COLLECTED: "Collected by the rider",
  CANCELLED: "Pickup cancelled",
};

export const STOP_STATE_TONE: Record<string, Tone> = {
  PENDING_PACK: "warn",
  READY_FOR_PICKUP: "plain",
  COLLECTED: "ok",
  CANCELLED: "danger",
};

export const stopStateLabel = (state: string | null) => (state === null ? "No rider pickup planned yet" : (STOP_STATE_LABEL[state] ?? "Pickup being updated"));

/** One more sentence under the pickup pill: what happens next. */
export const STOP_STATE_NEXT: Record<string, string> = {
  PENDING_PACK: "Pack the items in a sealed bag, then mark the order ready.",
  READY_FOR_PICKUP: "A BeautyBOX rider will come to your shop for the sealed bag.",
  COLLECTED: "The rider has the sealed bag. There is nothing more for you to do.",
  CANCELLED: "No rider will come for this order.",
};

export const ORDER_COPY = {
  title: "Orders",
  back: "Back to orders",
  listLabel: "Your orders",
  filterLabel: "Show orders",
  refresh: "Refresh",
  refreshing: "Refreshing",
  loadMore: "Load more",
  loadingMore: "Loading",
  loading: "Loading orders",
  noneForFilter: "No orders here right now.",
  orderName: (reference: string) => `Order ${reference}`,
  showing: (count: number, updated: string) => `${orderCountLabel(count)} shown. Updated at ${updated}.`,
  itemsTotal: "Items total",
  fee: "BeautyBOX fee",
  feeWithRate: (rate: string) => `BeautyBOX fee (${rate})`,
  youKeep: "You keep",
  items: "Items",
  productCode: "Product code",
  quantity: (count: number) => `Quantity ${count.toLocaleString("en-US")}`,
  each: "each",
  earnings: "Your earnings",
  pickup: "Rider pickup",
  noPickupYet: "BeautyBOX is planning the rider trip for this order.",
  waitingTitle: "Orders waiting for you",
  openOrders: "Open orders",
  accept: "Accept order",
  accepting: "Accepting",
  accepted: "Order accepted. Pack the items, then mark the order ready.",
  ready: "Mark ready for rider",
  markingReady: "Saving",
  readied: "Order marked ready. Ask the rider for their pickup code before you hand over the bag.",
  nextStep: "Next step",
  pickupTitle: "Rider pickup code",
  pickupLead: "Ask the BeautyBOX rider for their 4-digit pickup code before handing over the sealed bag",
  pickupField: "4-digit pickup code",
  confirmPickup: "Confirm rider pickup",
  confirmingPickup: "Checking the code",
  pickedUp: "Pickup confirmed. The rider has the sealed bag.",
  pickupLocked: "Pickup code locked after 5 wrong tries. Contact BeautyBOX Operations to confirm handover.",
  pickupLockedTitle: "Pickup code locked",
  outOfStock: "Item Out of Stock",
  outOfStockLead: "Use this only if you cannot supply these items. It cancels your part of the order.",
  cancelReason: "Why are you cancelling?",
  cancelReasonHelp: "BeautyBOX keeps this with the order.",
  cancelReasonDefault: "Item out of stock",
  cancelReasonMissing: "Say why you are cancelling.",
  cancelConfirm: "Cancel my items",
  cancelling: "Cancelling",
  cancelKeep: "Keep order",
  cancelled: "Order cancelled. The shopper will be refunded for your items.",
  cancelledTitle: "This order was cancelled",
  cancelledReason: (reason: string) => `Reason: ${reason}`,
  stoppedTitle: "This screen has stopped",
  reload: "Reload the page",
} as const;

// ---- Counts (Intl.PluralRules, spec 7.0) ----

const plural = new Intl.PluralRules("en-US");
const one = (count: number) => plural.select(count) === "one";
const whole = (count: number) => count.toLocaleString("en-US");

export const itemCountLabel = (count: number) => `${whole(count)} ${one(count) ? "item" : "items"}`;
export const orderCountLabel = (count: number) => `${whole(count)} ${one(count) ? "order" : "orders"}`;
export const waitingOrdersLabel = (count: number) => `${whole(count)} ${one(count) ? "order is" : "orders are"} waiting for you to accept.`;
export const triesLeftLabel = (count: number) => `${whole(count)} ${one(count) ? "try" : "tries"} left`;

// ---- Times, always in Kigali and never ticking (spec 7.0) ----

const kigaliParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "Africa/Kigali", weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

/**
 * A moment in Kigali, put together from its parts: the server and every phone then write it the
 * same way, whatever their own date style, so the page the server sent matches the one the phone draws.
 */
function inKigali(iso: string): { date: string; day: string; clock: string } {
  const part = Object.fromEntries(kigaliParts.formatToParts(new Date(iso)).map(({ type, value }) => [type, value]));
  return { date: `${part.year} ${part.month} ${part.day}`, day: `${part.weekday} ${part.day} ${part.month}`, clock: `${part.hour}:${part.minute}` };
}

/** The hour and minute in Kigali ("14:30"). */
export const kigaliTime = (iso: string) => inKigali(iso).clock;

/** A day and time in Kigali ("Thu 24 Dec, 08:30"), for lists of past events. */
export function kigaliDateTime(iso: string): string {
  const { day, clock } = inKigali(iso);
  return `${day}, ${clock}`;
}

/**
 * A time as the shop reads it: the hour alone when it is today in Kigali, the day and the hour when
 * it is not. `at` is the moment the screen was loaded, so the words stay still until the next load.
 */
export function kigaliWhen(iso: string, at: string): { sameDay: boolean; text: string } {
  const when = inKigali(iso);
  const sameDay = when.date === inKigali(at).date;
  return { sameDay, text: sameDay ? when.clock : `${when.day}, ${when.clock}` };
}

type OrderTimes = {
  state: string;
  slaDeadlineAt: string | null;
  acceptedAt: string | null;
  readyForPickupAt: string | null;
  pickedUpAt: string | null;
  deliveredConfirmedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
};

/** "Delivered at 11:00" today, "Delivered on Tue 22 Dec, 16:00" on another day. */
function happened(verb: string, iso: string, at: string): string {
  const when = kigaliWhen(iso, at);
  return `${verb} ${when.sameDay ? "at" : "on"} ${when.text}`;
}

/**
 * One calm line under an order's status: the time that matters now. An order waiting for the shop
 * shows the time it must be accepted by, after which BeautyBOX cancels it; that is the only deadline
 * a shop's order carries.
 */
export function orderTimeLabel(order: OrderTimes, at: string): string {
  switch (order.state) {
    case "PAID_PENDING_ACCEPT":
      return order.slaDeadlineAt ? `Accept by ${kigaliWhen(order.slaDeadlineAt, at).text}` : "Waiting for acceptance";
    case "ACCEPTED":
      return order.acceptedAt ? happened("Accepted", order.acceptedAt, at) : "Accepted";
    case "READY_FOR_PICKUP":
      return order.readyForPickupAt ? `Ready since ${kigaliWhen(order.readyForPickupAt, at).text}` : "Ready for the rider";
    case "PICKED_UP":
    case "IN_TRANSIT":
      return order.pickedUpAt ? happened("Collected", order.pickedUpAt, at) : "Collected by the rider";
    case "DELIVERED":
      return order.deliveredConfirmedAt ? happened("Delivered", order.deliveredConfirmedAt, at) : "Delivered";
    case "CANCELLED_BEFORE_PICKUP":
      return order.cancelledAt ? happened("Cancelled", order.cancelledAt, at) : "Cancelled";
    default:
      return happened("Placed", order.createdAt, at);
  }
}

// ---- What the order screen offers ----

type OrderStanding = { state: string; stop: { state: string; pickupCodeLocked: boolean } | null };

export type OrderActions = {
  /** The one main step the shop can take now. */
  primary: "ACCEPT" | "READY" | null;
  /** The rider's code: typed here, or locked for Operations after too many wrong tries. */
  pickup: "ENTRY" | "LOCKED" | null;
  /** The shop can still cancel: nothing has been handed to a rider. */
  canCancel: boolean;
};

const BEFORE_PICKUP = ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP"];

/** The server decides every command again; this only chooses what the screen shows. */
export function orderActions(order: OrderStanding): OrderActions {
  const collected = order.stop?.state === "COLLECTED";
  const awaitsRider = order.state === "READY_FOR_PICKUP" && !collected && order.stop?.state !== "CANCELLED";
  return {
    primary: order.state === "PAID_PENDING_ACCEPT" ? "ACCEPT" : order.state === "ACCEPTED" ? "READY" : null,
    pickup: awaitsRider ? (order.stop?.pickupCodeLocked ? "LOCKED" : "ENTRY") : null,
    canCancel: BEFORE_PICKUP.includes(order.state) && !collected,
  };
}

// ---- Rider pickup code ----

/** How many wrong codes lock a pickup. The server's own limit; a test keeps the two equal. */
export const PICKUP_CODE_TRIES = 5;

export const pickupTriesLeft = (attempts: number) => Math.max(0, PICKUP_CODE_TRIES - attempts);

/** What stays in the field as the seller types: digits only, four at most. */
export const cleanPickupCode = (typed: string) => typed.replace(/\D/g, "").slice(0, 4);

/** Why a code cannot be sent yet, or null when it can. A code that is not four digits is never sent, so it costs no try. */
export const pickupCodeProblem = (code: string) => (/^\d{4}$/.test(code) ? null : "Enter the 4-digit code the rider gives you.");

// ---- Cancelling for no stock ----

/** The cancel question: the exact order and the refund, so nothing is cancelled by mistake (spec 7.1). */
export function cancelDialogCopy(reference: string, subtotalRwf: number): { title: string; description: string } {
  return {
    title: `Cancel order ${reference}?`,
    description: `The shopper will be refunded ${formatRwf(subtotalRwf)} for your items. This cannot be undone.`,
  };
}

// ---- When a request is refused ----

export type OrderProblem = {
  message: string;
  /** Another account is signed in, or none: the screen sends nothing more. */
  stopped: boolean;
  /** The order may have changed: read it again before the seller tries again. */
  reload: boolean;
};

const UNCERTAIN = "We could not confirm whether that worked. Refresh to check before trying again.";

function refusal(error: unknown): { status: number; code: string; message: string } | null {
  if (!error || typeof error !== "object") return null;
  const { status, code, message } = error as { status?: unknown; code?: unknown; message?: unknown };
  return typeof status === "number" && typeof code === "string" && typeof message === "string" ? { status, code, message } : null;
}

/**
 * What to tell the seller when the API refuses (an ApiError) or does not answer. The server's own
 * sentences are kept for a refusal it explains (403, 409, 422); the rest get fixed words.
 */
export function orderProblem(error: unknown): OrderProblem {
  const refused = refusal(error);
  if (!refused) return { message: UNCERTAIN, stopped: false, reload: true };
  const { status, code, message } = refused;
  if (code === "ACCOUNT_CHANGED") return { message: "A different account is signed in now. Reload the page to continue.", stopped: true, reload: false };
  if (code === "UNCERTAIN" || code === "IDEMPOTENCY_CONFLICT") return { message: UNCERTAIN, stopped: false, reload: true };
  if (status === 401) return { message: "You are signed out. Sign in again to continue.", stopped: true, reload: false };
  if (code === "NETWORK") return { message, stopped: false, reload: false };
  if (code === "VERSION_CONFLICT") {
    return { message: "This order changed since you opened it. The latest details are shown now. Check them, then try again.", stopped: false, reload: true };
  }
  if (status === 404) return { message: "This order is no longer in your list. Go back to your orders.", stopped: false, reload: false };
  if (status === 429) return { message: "Too many tries in a short time. Wait a minute, then try again.", stopped: false, reload: false };
  if (status === 403 || status === 409 || status === 422) return { message, stopped: false, reload: status !== 403 };
  return { message: UNCERTAIN, stopped: false, reload: true };
}
