import "server-only";
import { randomUUID } from "node:crypto";
import type { Order, Prisma, ReturnDisposition, ReturnReason, ReturnRequest, VendorOrder } from "@/generated/prisma/client";
import { db, transaction, type Tx } from "@/server/db";
import { audit, type Actor } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { applyLotDelta } from "@/modules/inventory/stock";
import { postLedgerEntry } from "@/modules/ledger/ledger";
import { closeCaseIfDone, openRefundCase } from "@/modules/refunds/cases";
import { addObligationWithShortfall, allocateRefund } from "@/modules/refunds/obligations";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound, type FieldError } from "@/modules/shared/errors";
import { lockOrderAggregate, lockReceipt, lockRefundCase, lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { lineCommissions, splitLargestRemainder, sumUnits, takeUnits, unitAmounts } from "@/modules/shared/money-split";
import { formatRwf, toRwf } from "@/modules/shared/money";
import { PRIMARY_FULFILLMENT_SEQUENCE, findPrimaryFulfillment } from "@/modules/fulfillment/primary";
import { can } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import { canReturn, isOpenReturnRequest, returnWindowStart } from "./policy";

// Unit-level returns (Phase 2 M3a, spec §3.3 acceptReturn and §4.3.E). Staff record a return
// after a rider collected the goods and Ops inspected them. One command, one transaction:
//
// - Money is exact. A line's total (bundle saving included) and its share of the slice's
//   commission are split over its units; a return takes units from the highest number down,
//   cumulatively, so returning every unit across several returns refunds exactly the line total
//   and claws back exactly the seller net. A partial bundle return refunds the returned units'
//   share only; the kept items keep their bundle price (founder, 21 December 2026).
// - The collection fee (staff default: the order's delivery fee, may be lowered to 0) is paid by
//   the shopper for a change of mind (deducted from the refund) and by the shop otherwise
//   (BeautyBOX for its own products). The delivery fee is refunded once per order, on the first
//   return that is not a change of mind; each shop pays its share for its own products.
// - Only a THIRD_PARTY slice that earned at delivery (an EARNING entry exists) gets ledger
//   entries; a slice skipped at delivery is audited as RETURN_LEDGER_SKIPPED (ruling R9). Every
//   return entry is available at once (ruling R4). Zero amounts are never written (ruling R5):
//   a return that refunds 0 still records its units and ledger entries, with no refund.
// - A return is never refused for lack of refund headroom (ruling R11): when an earlier goodwill
//   refund used it, the RETURN obligation is still recorded in full, the part the receipt cannot
//   pay is a SHORTFALL_PLATFORM obligation that Finance pays, and pawaPay is asked only for the rest.
// - Stock moves only for RESTOCK (BeautyBOX's own goods): RETURN_ACCEPTED into the lots the line
//   was allocated from, lowest lot id first, cumulatively across returns.
//
// - A return can answer a shopper's return request (M4b, DR-203): the 7 days are then measured when the
//   shopper asked, and the request is COMPLETED once every unit it names is recorded. The units an open
//   request names are kept for it: no other return can take them.
//
// Lock order (DR-011): order aggregate (before earlier returns are read, so the return-line
// overlap guard is race-safe) -> inventory_lots (ASC) -> receipt -> refund case -> sellers (ASC).

export type AcceptReturnInput = {
  orderId: string;
  lines: { orderLineId: string; quantity: number }[];
  reason: ReturnReason;
  sealed: boolean;
  disposition: ReturnDisposition;
  collectionFeeRwf: number;
  note: string;
  outsideWindowReason?: string;
  dryRun?: boolean;
  /** The shopper's open return request that this return answers, wholly or in part (M4b). */
  returnRequestId?: string;
};

export type ReturnLineView = {
  orderLineId: string;
  vendorOrderId: string;
  quantity: number;
  firstUnit: number;
  lastUnit: number;
  netRwf: number;
  commissionRwf: number;
};

/** What one shop is charged for this return, as positive amounts (the ledger holds them as debits). */
export type SellerChargeView = {
  vendorOrderId: string;
  sellerId: string;
  clawbackRwf: number;
  collectionFeeRwf: number;
  deliveryRefundRwf: number;
};

export type ReturnView = {
  /** null for a dry run, which records nothing. */
  id: string | null;
  dryRun: boolean;
  orderId: string;
  receiptId: string;
  reason: ReturnReason;
  sealed: boolean;
  disposition: ReturnDisposition;
  currency: "RWF";
  netRwf: number;
  collectionFeeRwf: number;
  deliveryRefundRwf: number;
  /** The full amount owed for the return. */
  refundRwf: number;
  /** The part of refundRwf the receipt could no longer pay: BeautyBOX funds it outside pawaPay. */
  shortfallRwf: number;
  outsideWindowReason: string | null;
  /**
   * The refund case and the requested pawaPay refund (refundRwf - shortfallRwf); null when the
   * return refunds 0, and for a dry run. refundId is also null when the shortfall is the whole amount.
   */
  caseId: string | null;
  refundId: string | null;
  lines: ReturnLineView[];
  sellerCharges: SellerChargeView[];
  createdAt: string | null;
};

/** Thrown inside the transaction to roll a dry run back; carries the computed view out. */
class DryRunRollback extends Error {
  constructor(readonly view: ReturnView) {
    super("Dry run rolled back");
  }
}

const sum = (values: bigint[]) => values.reduce((n, v) => n + v, 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

function invalid(message: string, fieldErrors: FieldError[]): DomainError {
  return new DomainError("VALIDATION_ERROR", message, { fieldErrors });
}

function notAllowed(message: string): DomainError {
  return new DomainError("ACTION_NOT_ALLOWED", message);
}

/** At least one item, each once, with at least one unit. */
export function checkReturnLines(lines: AcceptReturnInput["lines"]): void {
  if (lines.length === 0) throw invalid("Choose at least one item to return.", [{ field: "lines", message: "Required." }]);
  const seen = new Set<string>();
  lines.forEach((line, index) => {
    if (seen.has(line.orderLineId)) throw invalid("Each item can be listed once.", [{ field: `lines[${index}].orderLineId`, message: "Listed twice." }]);
    seen.add(line.orderLineId);
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1) {
      throw invalid("Return at least one unit of each item.", [{ field: `lines[${index}].quantity`, message: "Must be 1 or more." }]);
    }
  });
}

/** Checks that need no database: capability, the ADMIN-only window override, the shape of the request. */
function checkRequest(staff: StaffIdentity, input: AcceptReturnInput): { note: string; outsideWindowReason: string | null } {
  if (!can(staff.role, "fulfillment.write") || !can(staff.role, "refunds.request")) {
    throw new DomainError("FORBIDDEN", "Your role does not allow recording returns.");
  }
  let outsideWindowReason: string | null = null;
  if (input.outsideWindowReason !== undefined) {
    if (staff.role !== "ADMIN") throw new DomainError("FORBIDDEN", "Only an administrator can accept a return after the return window.");
    outsideWindowReason = input.outsideWindowReason.trim();
    if (!outsideWindowReason) throw invalid("Give the reason for accepting this return late.", [{ field: "outsideWindowReason", message: "Required." }]);
  }
  const note = input.note.trim();
  if (!note) throw invalid("Add a note about the returned items.", [{ field: "note", message: "Required." }]);
  checkReturnLines(input.lines);
  if (!Number.isSafeInteger(input.collectionFeeRwf) || input.collectionFeeRwf < 0) {
    throw invalid("The collection fee must be 0 or more.", [{ field: "collectionFeeRwf", message: "Must be 0 or more." }]);
  }
  return { note, outsideWindowReason };
}

export const NOT_SEALED_MESSAGE = "A change of mind return is accepted only for an unopened, sealed item.";

/** The units that `quantity` more units back take when `already` were returned, and their part of `total` (a line's total or its commission). */
export function returnedUnits(total: bigint, already: number, quantity: number, lineQuantity: number): { firstUnit: number; lastUnit: number; amount: bigint } {
  const { firstUnit, lastUnit } = takeUnits(already, quantity, lineQuantity);
  return { firstUnit, lastUnit, amount: sumUnits(unitAmounts(total, lineQuantity), firstUnit, lastUnit) };
}

/**
 * What the shopper gets back: the items, less the collection fee for a change of mind (never below 0), plus the
 * delivery fee on the order's first return that is not a change of mind.
 */
export function refundOwed(input: { changeOfMind: boolean; net: bigint; fee: bigint; deliveryRefund: bigint }): bigint {
  const { changeOfMind, net, fee, deliveryRefund } = input;
  return (changeOfMind ? (net > fee ? net - fee : 0n) : net) + deliveryRefund;
}

/** The delivery fee that the order's first return which is not a change of mind gives back. */
export const deliveryRefundOf = (order: Pick<Order, "effectiveDeliveryRwf" | "deliveryRwf">): bigint => order.effectiveDeliveryRwf ?? order.deliveryRwf;

/** One collection was agreed for a request, however many returns it is recorded in: what is left of its fee, for a change of mind. */
export const collectionFeeLeft = (
  order: Pick<Order, "deliveryRwf"> & { returnRecords: { returnRequestId: string | null; reason: ReturnReason; collectionFeeRwf: bigint }[] }, requestId: string,
): bigint =>
  order.deliveryRwf - sum(order.returnRecords.filter((r) => r.returnRequestId === requestId && r.reason === "CHANGE_OF_MIND").map((r) => r.collectionFeeRwf));

/** A shop's items that were cancelled before delivery never reached the shopper. */
export const isCancelledSlice = (slice: Pick<VendorOrder, "cancelledAt" | "state">): boolean =>
  slice.cancelledAt !== null || slice.state === "CANCELLED_BEFORE_PICKUP";

/** Units of a line that came back in these returns. */
export const unitsBack = (records: { lines: { orderLineId: string; quantity: number }[] }[], orderLineId: string): number =>
  records.flatMap((record) => record.lines).filter((line) => line.orderLineId === orderLineId).reduce((n, line) => n + line.quantity, 0);

/** What waitingUnits needs of an order, its requests oldest first. */
export const RETURN_UNITS = {
  lines: { select: { id: true, quantity: true } },
  returnRecords: { select: { returnRequestId: true, reason: true, collectionFeeRwf: true, lines: { select: { orderLineId: true, quantity: true } } } },
  returnRequests: { select: { id: true, state: true, lines: { select: { orderLineId: true, quantity: true } } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
} satisfies Prisma.OrderSelect;

/**
 * The units each open return request of an order still waits for, by request and order line, without lines it waits
 * no more for. Never more than the line still has: the build before M4b, back after a rollback, can record units that
 * a request waits for, and then the oldest request comes first. Read it with the order locked to decide.
 */
export function waitingUnits(order: Prisma.OrderGetPayload<{ select: typeof RETURN_UNITS }>): Map<string, Map<string, number>> {
  const left = new Map(order.lines.map((line) => [line.id, line.quantity - unitsBack(order.returnRecords, line.id)]));
  return new Map(order.returnRequests.filter((request) => isOpenReturnRequest(request.state)).map((request) => {
    const recorded = order.returnRecords.filter((record) => record.returnRequestId === request.id);
    const waiting = new Map<string, number>();
    for (const { orderLineId, quantity } of request.lines) {
      const units = Math.min(quantity - unitsBack(recorded, orderLineId), left.get(orderLineId)!);
      if (units <= 0) continue;
      waiting.set(orderLineId, units);
      left.set(orderLineId, left.get(orderLineId)! - units);
    }
    return [request.id, waiting];
  }));
}

/** The return policy, with the ADMIN override for the window only (never for an unsealed change of mind). */
function checkPolicy(input: AcceptReturnInput, deliveredConfirmedAt: Date | null, at: Date, outsideWindowReason: string | null): boolean {
  const verdict = canReturn({ reason: input.reason, sealed: input.sealed, deliveredConfirmedAt, at });
  if (verdict.ok) return false;
  if (verdict.code === "NOT_DELIVERED") throw notAllowed("This order's delivery has not been confirmed, so nothing can be returned yet.");
  if (verdict.code === "NOT_SEALED") throw notAllowed(NOT_SEALED_MESSAGE);
  if (outsideWindowReason === null) {
    throw notAllowed("The 7-day return window has passed. Only an administrator can accept this return, with a reason.");
  }
  // Outside the window with an ADMIN reason: the sealed rule still applies (canReturn reports the window first).
  if (input.reason === "CHANGE_OF_MIND" && !input.sealed) throw notAllowed(NOT_SEALED_MESSAGE);
  return true;
}

/**
 * When a delivered order's return window starts (ruling R19). Normally the first trip's delivery.
 * On a split order the first trip can end up carrying nothing: the shop whose items were planned
 * on it was cancelled after the others moved to a later trip. That trip is never delivered, so the
 * window then starts at the first later trip that was delivered with goods a rider collected. An
 * order that is not DELIVERED returns null. The staff returns dialog (returns/read.ts) and
 * acceptReturn both read the start here, so they always agree.
 */
export async function orderReturnWindowStart(tx: Tx, order: { id: string; state: Order["state"] }): Promise<Date | null> {
  if (order.state !== "DELIVERED") return null;
  const first = returnWindowStart(await findPrimaryFulfillment(tx, order.id));
  if (first !== null) return first;
  return returnWindowStart(
    await tx.fulfillment.findFirst({
      where: { orderId: order.id, sequence: { gt: PRIMARY_FULFILLMENT_SEQUENCE }, state: "DELIVERED", stops: { some: { state: "COLLECTED" } } },
      orderBy: { sequence: "asc" },
    }),
  );
}

type PlannedLine = ReturnLineView & { slice: VendorOrder; net: bigint; commission: bigint };

/**
 * Units go back into the lots the line was shipped from, lowest lot id first. Units restocked by
 * earlier returns of the line have already filled the first lots, so they are skipped.
 */
async function restockPlan(tx: Tx, line: { id: string }, alreadyRestocked: number, quantity: number, field: string): Promise<Map<string, number>> {
  const allocations = await tx.allocation.findMany({ where: { orderLineId: line.id, state: "SHIPPED" }, orderBy: [{ lotId: "asc" }, { id: "asc" }] });
  const perLot = new Map<string, number>();
  for (const a of allocations) perLot.set(a.lotId, (perLot.get(a.lotId) ?? 0) + a.quantity);
  let skip = alreadyRestocked;
  let left = quantity;
  const plan = new Map<string, number>();
  for (const [lotId, shipped] of perLot) {
    const free = shipped - Math.min(skip, shipped);
    skip -= shipped - free;
    const take = Math.min(free, left);
    if (take > 0) plan.set(lotId, take);
    left -= take;
  }
  if (left > 0) throw invalid("This item's stock records cannot take it back. Record it as written off.", [{ field, message: "Not restockable." }]);
  return plan;
}

/** Everything a return writes, in DR-011 order. Returns the new return record's id. */
async function recordReturn(
  tx: Tx,
  staff: StaffIdentity,
  input: AcceptReturnInput,
  checked: { note: string; outsideWindowReason: string | null },
  storedKey: string,
  requestId: string | null,
): Promise<string> {
  const actor: Actor = { type: "STAFF", id: staff.staffId };
  // The order aggregate first: returns of one order are serialized, so the earlier returns read
  // below are every earlier return, and the return-line overlap guard cannot be raced.
  const order: Order = await lockOrderAggregate(tx, input.orderId);
  if (order.state !== "DELIVERED") throw notAllowed("Only a delivered order can have a return.");
  const at = now();
  let returnRequest: (ReturnRequest & { lines: { orderLineId: string }[] }) | null = null;
  if (input.returnRequestId !== undefined) {
    returnRequest = await tx.returnRequest.findFirst({
      where: { id: input.returnRequestId, orderId: order.id }, include: { lines: { select: { orderLineId: true } } },
    });
    if (!returnRequest) throw notFound();
    if (!isOpenReturnRequest(returnRequest.state)) throw notAllowed("This return request is closed, so nothing more can be recorded for it.");
  }
  // The shopper asked in time when the request was made in time, however long the collection took.
  const outsideWindow = checkPolicy(input, await orderReturnWindowStart(tx, order), returnRequest?.createdAt ?? at, checked.outsideWindowReason);
  const units = await tx.order.findUniqueOrThrow({ where: { id: order.id }, select: RETURN_UNITS });
  const waiting = waitingUnits(units);
  const answered = returnRequest ? waiting.get(returnRequest.id)! : null;
  const asked = new Set(returnRequest?.lines.map((line) => line.orderLineId));
  const others = [...waiting.values()].filter((units) => units !== answered);

  const orderLines = await tx.orderLine.findMany({
    where: { orderId: order.id, snapshotRevision: order.snapshotRevision },
    include: { variant: { select: { product: { select: { sellerId: true } } } } },
  });
  const slices = await tx.vendorOrder.findMany({ where: { orderId: order.id, snapshotRevision: order.snapshotRevision, supersededAt: null } });
  const earlier = await tx.returnLine.findMany({
    where: { orderLineId: { in: input.lines.map((l) => l.orderLineId) } },
    select: { orderLineId: true, quantity: true, returnRecord: { select: { disposition: true } } },
  });

  const fee = BigInt(input.collectionFeeRwf);
  if (fee > order.deliveryRwf) {
    throw invalid(`The collection fee can be at most the order's delivery fee (${formatRwf(toRwf(order.deliveryRwf))}).`, [{ field: "collectionFeeRwf", message: "Too high." }]);
  }

  if (returnRequest && input.reason === "CHANGE_OF_MIND") {
    const feeLeft = collectionFeeLeft({ deliveryRwf: order.deliveryRwf, returnRecords: units.returnRecords }, returnRequest.id);
    if (fee > feeLeft) {
      throw invalid(`At most ${formatRwf(toRwf(feeLeft))} of the collection fee is left for this request.`, [{ field: "collectionFeeRwf", message: "Too high." }]);
    }
  }

  const commissionsBySlice = new Map<string, Map<string, bigint>>();
  const planned: PlannedLine[] = [];
  const restock = new Map<string, number>();
  for (const [index, requested] of input.lines.entries()) {
    const field = `lines[${index}]`;
    const line = orderLines.find((l) => l.id === requested.orderLineId);
    if (!line) throw invalid("This item is not part of the order.", [{ field: `${field}.orderLineId`, message: "Not in this order." }]);
    const slice = slices.find((s) => s.sellerId === line.variant.product.sellerId);
    if (!slice) throw new Error(`Order line ${line.id} has no seller slice.`);
    if (isCancelledSlice(slice)) {
      throw invalid("This shop's items were cancelled before delivery, so they cannot be returned.", [{ field: `${field}.orderLineId`, message: "Cancelled." }]);
    }
    const previous = earlier.filter((r) => r.orderLineId === line.id);
    const already = previous.reduce((n, r) => n + r.quantity, 0);
    if (already + requested.quantity > line.quantity) {
      const message = already === line.quantity ? "All of this item has already been returned." : `Only ${line.quantity - already} of this item can still be returned.`;
      throw invalid(message, [{ field: `${field}.quantity`, message: "More than was delivered." }]);
    }
    if (answered) {
      if (!asked.has(line.id)) throw invalid("This item is not part of the return request.", [{ field: `${field}.orderLineId`, message: "Not in this request." }]);
      const left = answered.get(line.id) ?? 0;
      if (requested.quantity > left) {
        const message = left === 0 ? "Nothing of this item is left to record for this return request." : `The return request has ${left} of this item left to record.`;
        throw invalid(message, [{ field: `${field}.quantity`, message: "More than was asked for." }]);
      }
    }
    const free = line.quantity - already - others.reduce((n, units) => n + (units.get(line.id) ?? 0), 0);
    if (requested.quantity > free) {
      const message = free === 0
        ? "All that is left of this item is in an open return request. Record it for that request."
        : `Only ${free} of this item can be returned here: the others are in an open return request. Record them for that request.`;
      throw invalid(message, [{ field: `${field}.quantity`, message: "In an open return request." }]);
    }
    if (input.disposition === "RESTOCK" && slice.sellerType !== "FIRST_PARTY") {
      throw invalid("Only BeautyBOX's own products can be put back in stock.", [{ field: "disposition", message: "Not for a shop's product." }]);
    }
    if (input.disposition === "RETURN_TO_SELLER" && slice.sellerType !== "THIRD_PARTY") {
      throw invalid("Only a shop's products can go back to the shop.", [{ field: "disposition", message: "Not for BeautyBOX's own product." }]);
    }

    let commissions = commissionsBySlice.get(slice.id);
    if (!commissions) {
      commissions = lineCommissions(slice.commissionRwf ?? 0n, orderLines.filter((l) => l.variant.product.sellerId === slice.sellerId));
      commissionsBySlice.set(slice.id, commissions);
    }
    const { firstUnit, lastUnit, amount: net } = returnedUnits(line.lineTotalRwf, already, requested.quantity, line.quantity);
    const commission = returnedUnits(commissions.get(line.id) ?? 0n, already, requested.quantity, line.quantity).amount;
    planned.push({
      orderLineId: line.id, vendorOrderId: slice.id, quantity: requested.quantity, firstUnit, lastUnit,
      netRwf: toRwf(net), commissionRwf: toRwf(commission), slice, net, commission,
    });

    if (input.disposition === "RESTOCK") {
      const restocked = previous.filter((r) => r.returnRecord.disposition === "RESTOCK").reduce((n, r) => n + r.quantity, 0);
      for (const [lotId, quantity] of await restockPlan(tx, line, restocked, requested.quantity, `${field}.quantity`)) {
        restock.set(lotId, (restock.get(lotId) ?? 0) + quantity);
      }
    }
  }

  // The refund: the returned units' net, less the fee for a change of mind (never below 0), plus
  // the delivery fee on the order's first return that is not a change of mind.
  const changeOfMind = input.reason === "CHANGE_OF_MIND";
  const netTotal = sum(planned.map((p) => p.net));
  const earlierFault = await tx.returnRecord.count({ where: { orderId: order.id, reason: { not: "CHANGE_OF_MIND" } } });
  const deliveryRefund = !changeOfMind && earlierFault === 0 ? deliveryRefundOf(order) : 0n;
  const refundAmount = refundOwed({ changeOfMind, net: netTotal, fee, deliveryRefund });

  // Per slice of this return (ASC id): its net, the seller net of its units, and its shares of the
  // fee the shops pay (not for a change of mind) and of the delivery refund, by net.
  //
  // The delivery refund on an order from several shops (DR-185). The shopper gets the whole
  // effective delivery fee back once, on the order's first return that is not a change of mind. It
  // is split only across the shops whose items are in THIS return, by the net of the returned
  // units (largest remainder, so the shares add up to the fee exactly). A shop with nothing in
  // this return is not in `groups`, so it is never charged for another shop's fault, and a later
  // faulty return finds earlierFault > 0 and refunds no delivery, so it is never charged afterwards
  // either. BeautyBOX's own share, and the share of a shop that has no earning yet, is not charged
  // to anyone: BeautyBOX carries it.
  const sliceIds = [...new Set(planned.map((p) => p.vendorOrderId))].sort();
  const groups = sliceIds.map((id) => {
    const lines = planned.filter((p) => p.vendorOrderId === id);
    return { slice: lines[0]!.slice, net: sum(lines.map((p) => p.net)), sellerNet: sum(lines.map((p) => p.net - p.commission)) };
  });
  const weights = groups.map((g) => g.net);
  const share = (total: bigint) => (total > 0n && sum(weights) > 0n ? splitLargestRemainder(total, weights) : weights.map(() => 0n));
  const feeShares = share(changeOfMind ? 0n : fee);
  const deliveryShares = share(deliveryRefund);

  const returnId = randomUUID();
  const charges: { slice: VendorOrder; clawback: bigint; fee: bigint; delivery: bigint }[] = [];
  const skipped: VendorOrder[] = [];
  for (const [index, group] of groups.entries()) {
    if (group.slice.sellerType !== "THIRD_PARTY") continue; // BeautyBOX's own share: no ledger
    const earned = await tx.vendorLedgerEntry.count({ where: { vendorOrderId: group.slice.id, type: "EARNING" } });
    if (earned === 0) {
      skipped.push(group.slice);
      continue;
    }
    // Cumulative clawbacks never exceed the slice's seller net.
    const clawedBack = (await tx.vendorLedgerEntry.aggregate({ where: { vendorOrderId: group.slice.id, type: "RETURN_CLAWBACK" }, _sum: { amountRwf: true } }))._sum.amountRwf ?? 0n;
    const left = (group.slice.vendorNetRwf ?? 0n) + clawedBack;
    const clawback = min(group.sellerNet, left > 0n ? left : 0n);
    charges.push({ slice: group.slice, clawback, fee: feeShares[index]!, delivery: deliveryShares[index]! });
  }

  const receipt = await tx.paymentReceipt.findFirst({ where: { orderId: order.id, disposition: "APPLIED" }, orderBy: [{ verifiedAt: "asc" }, { id: "asc" }] });
  if (!receipt) throw notAllowed("This order has no verified payment to refund.");

  // Stock, before the receipt (DR-011: inventory_lots ASC id).
  const movementReason = `Return ${returnId}: ${checked.note}`.slice(0, 500);
  for (const lotId of [...restock.keys()].sort()) {
    await applyLotDelta(tx, lotId, { onHand: restock.get(lotId)!, reserved: 0, committed: 0 }, {
      type: "RETURN_ACCEPTED", reason: movementReason, actor, orderId: order.id, dedupeKey: `return:${returnId}:${lotId}`,
    });
  }

  await lockReceipt(tx, receipt.id);
  let caseId: string | null = null;
  if (refundAmount > 0n) {
    // The return is owed even when goodwill used the receipt's headroom: the case is opened anyway
    // and the part the receipt cannot pay becomes a platform shortfall (ruling R11).
    caseId = await openRefundCase(
      tx,
      { orderId: order.id, receiptId: receipt.id, source: "RETURN", reason: `Return: ${checked.note}`.slice(0, 500), requestedByStaffId: staff.staffId },
      { evenWhenExhausted: true },
    );
    if (!caseId) throw new Error("A refund case must open for a return.");
    await lockRefundCase(tx, caseId);
  }

  await tx.returnRecord.create({
    data: {
      id: returnId, orderId: order.id, receiptId: receipt.id, reason: input.reason, sealedAttested: input.sealed, disposition: input.disposition,
      collectionFeeRwf: fee, deliveryRefundRwf: deliveryRefund, refundRwf: refundAmount,
      outsideWindowReason: outsideWindow ? checked.outsideWindowReason : null, recordedByStaffId: staff.staffId, idempotencyKey: storedKey, createdAt: at,
      returnRequestId: returnRequest?.id ?? null,
    },
    select: { id: true },
  });
  await tx.returnLine.createMany({
    data: planned.map((p) => ({
      returnRecordId: returnId, orderLineId: p.orderLineId, vendorOrderId: p.vendorOrderId, quantity: p.quantity,
      firstUnit: p.firstUnit, lastUnit: p.lastUnit, netRwf: p.net, commissionRwf: p.commission,
    })),
  });

  let refundId: string | null = null;
  let shortfallRwf = 0n;
  if (caseId) {
    // What the shops fund of this refund: their seller net back and their delivery shares.
    const vendorFunded = sum(charges.map((c) => c.clawback + c.delivery));
    const owed = await addObligationWithShortfall(tx, {
      caseId, orderId: order.id, receiptId: receipt.id, source: "RETURN", amountRwf: refundAmount, returnRecordId: returnId,
      vendorClawbackRwf: min(vendorFunded, refundAmount), dedupeKey: `return:${returnId}`,
    });
    shortfallRwf = owed.shortfallRwf;
    // pawaPay refunds only what the receipt can still pay; BeautyBOX funds the shortfall outside pawaPay.
    if (owed.payableRwf > 0n) {
      const refund = await tx.refund.create({
        data: { caseId, receiptId: receipt.id, amountRwf: owed.payableRwf, reason: `Return: ${checked.note}`.slice(0, 500), requestedByStaffId: staff.staffId },
        select: { id: true },
      });
      refundId = refund.id;
      // This return's own obligation, never an older one still open on the same case.
      await allocateRefund(tx, refund.id, { targetObligationId: owed.obligationId });
    } else {
      // Nothing for pawaPay: a case whose whole gap is platform-funded has no refund to wait for.
      await closeCaseIfDone(tx, caseId);
    }
  }

  // Sellers last (DR-011: ASC id), then their entries; postLedgerEntry skips a zero amount.
  // The shops of the request too: recording a shop's last part, or what completes the request, frees earnings for a payout.
  const requestSellers = returnRequest
    ? orderLines.filter((l) => asked.has(l.id)).map((l) => l.variant.product.sellerId)
      .filter((id) => slices.some((s) => s.sellerId === id && s.sellerType === "THIRD_PARTY"))
    : [];
  await lockSellers(tx, [...charges.map((c) => c.slice.sellerId), ...requestSellers]);
  for (const c of charges) {
    const link = { sellerId: c.slice.sellerId, vendorOrderId: c.slice.id, returnRecordId: returnId, availableAt: at, createdByStaffId: staff.staffId };
    await postLedgerEntry(tx, { ...link, type: "RETURN_CLAWBACK", amountRwf: -c.clawback, dedupeKey: `clawback:${returnId}:${c.slice.id}` });
    await postLedgerEntry(tx, { ...link, type: "RETURN_COLLECTION_FEE", amountRwf: -c.fee, dedupeKey: `return-fee:${returnId}:${c.slice.id}` });
    await postLedgerEntry(tx, { ...link, type: "RETURN_DELIVERY_REFUND", amountRwf: -c.delivery, dedupeKey: `return-delivery:${returnId}:${c.slice.id}` });
  }
  for (const slice of skipped) {
    await audit(tx, {
      actor, entityType: "vendor_order", entityId: slice.id, action: "RETURN_LEDGER_SKIPPED",
      after: { orderId: order.id, returnRecordId: returnId, sliceId: slice.id, state: slice.state },
      reason: "This shop's slice earned nothing at delivery, so the return charges it nothing. The shopper is refunded in full.",
      requestId,
    });
  }

  if (returnRequest && answered) {
    const completed = [...answered].every(([orderLineId, units]) => planned.some((p) => p.orderLineId === orderLineId && p.quantity === units));
    // Taking the items back approves a request nobody decided on yet.
    const state = completed ? "COMPLETED" : "APPROVED";
    await tx.returnRequest.update({
      where: { id: returnRequest.id },
      data: { state, decidedByStaffId: returnRequest.decidedByStaffId ?? staff.staffId, version: { increment: 1 }, updatedAt: now() },
    });
    if (state !== returnRequest.state) {
      await audit(tx, {
        actor, entityType: "return_request", entityId: returnRequest.id, action: `RETURN_REQUEST_${state}`,
        before: { state: returnRequest.state }, after: { orderId: order.id, state, returnRecordId: returnId }, requestId,
      });
    }
  }

  await audit(tx, {
    actor, entityType: "return_record", entityId: returnId, action: "RETURN_ACCEPTED",
    after: {
      orderId: order.id, reason: input.reason, sealed: input.sealed, disposition: input.disposition,
      lines: planned.map((p) => ({ orderLineId: p.orderLineId, quantity: p.quantity, firstUnit: p.firstUnit, lastUnit: p.lastUnit, netRwf: p.netRwf })),
      netRwf: toRwf(netTotal), collectionFeeRwf: toRwf(fee), deliveryRefundRwf: toRwf(deliveryRefund), refundRwf: toRwf(refundAmount),
      shortfallRwf: toRwf(shortfallRwf), caseId, refundId, outsideWindow, outsideWindowReason: outsideWindow ? checked.outsideWindowReason : null,
      ...(returnRequest ? { returnRequestId: returnRequest.id } : {}),
    },
    reason: checked.note,
    requestId,
  });
  return returnId;
}

/** A recorded return as staff see it, read back from its rows. */
async function readReturnView(client: Tx | ReturnType<typeof db>, id: string): Promise<ReturnView> {
  const record = await client.returnRecord.findUniqueOrThrow({
    where: { id },
    include: { lines: { orderBy: [{ orderLineId: "asc" }, { firstUnit: "asc" }] }, ledgerEntries: { orderBy: { vendorOrderId: "asc" } } },
  });
  // The refund for this return's own obligation: its latest allocation that was not released.
  const obligation = await client.refundObligation.findUnique({
    where: { dedupeKey: `return:${id}` },
    select: { caseId: true, allocations: { where: { releasedAt: null }, select: { refundId: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1 } },
  });
  const shortfall = await client.refundObligation.findUnique({ where: { dedupeKey: `return:${id}:shortfall` }, select: { amountRwf: true } });
  const charges = new Map<string, SellerChargeView>();
  for (const entry of record.ledgerEntries) {
    const vendorOrderId = entry.vendorOrderId!;
    const charge = charges.get(vendorOrderId) ?? { vendorOrderId, sellerId: entry.sellerId, clawbackRwf: 0, collectionFeeRwf: 0, deliveryRefundRwf: 0 };
    const amount = toRwf(-entry.amountRwf);
    if (entry.type === "RETURN_CLAWBACK") charge.clawbackRwf = amount;
    else if (entry.type === "RETURN_COLLECTION_FEE") charge.collectionFeeRwf = amount;
    else if (entry.type === "RETURN_DELIVERY_REFUND") charge.deliveryRefundRwf = amount;
    charges.set(vendorOrderId, charge);
  }
  return {
    id: record.id,
    dryRun: false,
    orderId: record.orderId,
    receiptId: record.receiptId,
    reason: record.reason,
    sealed: record.sealedAttested,
    disposition: record.disposition,
    currency: "RWF",
    netRwf: toRwf(sum(record.lines.map((l) => l.netRwf))),
    collectionFeeRwf: toRwf(record.collectionFeeRwf),
    deliveryRefundRwf: toRwf(record.deliveryRefundRwf),
    refundRwf: toRwf(record.refundRwf),
    shortfallRwf: toRwf(shortfall?.amountRwf ?? 0n),
    outsideWindowReason: record.outsideWindowReason,
    caseId: obligation?.caseId ?? null,
    refundId: obligation?.allocations[0]?.refundId ?? null,
    lines: record.lines.map((l) => ({
      orderLineId: l.orderLineId, vendorOrderId: l.vendorOrderId, quantity: l.quantity, firstUnit: l.firstUnit, lastUnit: l.lastUnit,
      netRwf: toRwf(l.netRwf), commissionRwf: toRwf(l.commissionRwf),
    })),
    // Ledger entries are read in vendor order id order, so the charges are in slice order.
    sellerCharges: [...charges.values()],
    createdAt: record.createdAt.toISOString(),
  };
}

/**
 * Records a return (spec §3.3 acceptReturn): the returned units, the refund owed for them (a
 * RETURN obligation and a REQUESTED refund allocated to it), the shops' ledger entries, the stock
 * disposition and the audit, in one transaction. Idempotent by key: a replay returns the first
 * return. Needs fulfillment.write and refunds.request; only an ADMIN may accept a return after the
 * 7-day window, with a reason. With `returnRequestId` the window counts to the moment the shopper asked.
 *
 * With `dryRun`, every check runs and every amount is computed inside the transaction, which is
 * then rolled back: nothing is written, not even the idempotency claim or the audit.
 */
export async function acceptReturn(staff: StaffIdentity, input: AcceptReturnInput, idempotencyKey: string, requestId: string | null): Promise<ReturnView> {
  const checked = checkRequest(staff, input);
  const { dryRun = false, ...request } = input;
  const scope = `staff:${staff.staffId}:return:${input.orderId}`;
  try {
    const id = await transaction(async (tx) => {
      await setCommandTimeouts(tx);
      if (dryRun) {
        const draftId = await recordReturn(tx, staff, request, checked, `dry-run:${randomUUID()}`, requestId);
        const view = await readReturnView(tx, draftId);
        throw new DryRunRollback({ ...view, id: null, dryRun: true, caseId: null, refundId: null, createdAt: null });
      }
      const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: requestHash("acceptReturn", request) });
      if (claim.kind === "REPLAY") return claim.resourceId;
      const returnId = await recordReturn(tx, staff, request, checked, `${scope}:${idempotencyKey}`, requestId);
      await completeIdempotencyKey(tx, claim.recordId, { resourceType: "return_record", resourceId: returnId, responseStatus: 201 });
      return returnId;
    });
    return readReturnView(db(), id);
  } catch (error) {
    if (error instanceof DryRunRollback) return error.view;
    throw error;
  }
}
