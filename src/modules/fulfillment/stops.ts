import "server-only";
import { randomUUID } from "node:crypto";
import type { DeliveryState, FulfillmentStop, FulfillmentStopState, Order, SellerType, VendorOrder, VendorOrderState } from "@/generated/prisma/client";
import { db, transaction, type Tx } from "@/server/db";
import { audit, type Actor } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { recomputeSellerPayoutHold } from "@/modules/payouts/hold";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockFulfillmentsAndStops, lockOrderAggregate, lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { can, type Capability } from "@/modules/staff/capabilities";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { VendorContext } from "@/modules/vendors/identity";
import { MAY_HANDLE_PAID_ORDERS_SELECT, mayHandlePaidOrders } from "@/modules/vendors/standing";
import {
  MAX_PICKUP_CODE_ATTEMPTS,
  decryptPickupCode,
  encryptPickupCode,
  formatSpacedPickupCode,
  generatePickupCode,
  hashPickupCode,
  pickupCodeAriaLabel,
  verifyPickupCodeHash,
} from "./pickup-code";

// Pickup stops of a rider trip (Phase 2 M3b-1, DR-185; spec §4.3.B and §4.3.D).
//
// A rider trip (commerce.fulfillments) has one stop per shop slice of the order. The shop accepts
// its slice, packs it and marks it ready; the rider then says a 4-digit code at the counter and the
// shop types it in, which records that the goods changed hands (stop COLLECTED, slice PICKED_UP).
// Stock stays COMMITTED until the whole trip is handed over (HAND_OVER in commands.ts).
//
// Every command here sets the 5s lock and 15s statement timeouts and locks in DR-011 order:
// order -> vendor_orders (lockOrderAggregate) -> fulfillments -> fulfillment_stops
// (lockFulfillmentsAndStops) -> sellers (lockSellers), taking only the locks it needs.
//
// A shop's own command is authorized twice: on plain reads before any lock (authorizeSlice), and
// again under the seller lock once the order is locked (revalidateVendor), so a suspension, a
// member switched off or a two-step reset that lands while the command waits still refuses it.
//
// A pickup code is never written to a log, an audit record or an idempotency record.

type SliceActor = VendorContext | StaffIdentity;

export type VendorOrderStepResult = {
  orderId: string;
  orderVersion: number;
  vendorOrderId: string;
  state: VendorOrderState;
  stopId: string | null;
  stopState: FulfillmentStopState | null;
};

export type SplitOverrideResult = { orderId: string; orderVersion: number; fulfillmentId: string; sequence: number; stopIds: string[] };
export type HeldAtHubResult = { orderId: string; orderVersion: number; fulfillmentId: string; heldAtHub: boolean };
export type ComplaintPauseResult = {
  orderId: string;
  orderVersion: number;
  complaintPayoutHoldActive: boolean;
  sellers: { sellerId: string; payoutHoldActive: boolean }[];
};

export type DispatchBriefStop = {
  stopId: string;
  sequence: number;
  state: FulfillmentStopState;
  vendorOrderId: string;
  vendorOrderReference: string;
  sellerId: string;
  sellerType: SellerType;
  shopName: string;
  pickup: { label: string; addressText: string; lat: number; lng: number; mapUrl: string } | null;
  /**
   * Only for a shop's stop the rider has not collected yet and that is not locked. Always null while
   * the order waits for the shopper's choice (shopperChoiceState PENDING): nothing is collected then.
   */
  pickupCode: { spaced: string; ariaLabel: string } | null;
  pickupCodeLocked: boolean;
};

export type DispatchBrief = {
  orderId: string;
  orderReference: string;
  /** Present when the staff member may read recipient contact details (orders.readContact). */
  recipient: { name: string; phone: string; landmark: string | null; instructions: string | null; mapUrl: string } | null;
  trips: {
    fulfillmentId: string;
    sequence: number;
    state: DeliveryState;
    riderReference: string | null;
    heldAtHub: boolean;
    splitReason: string | null;
    stops: DispatchBriefStop[];
  }[];
  /** The brief as plain text, ready to paste into WhatsApp. It holds pickup codes: never log it. */
  text: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOUR_DIGITS = /^\d{4}$/;
const ROLE_REFUSAL = "Your role does not allow this action.";
const OWN_GOODS = "BeautyBOX's own items are prepared and handed over through the order itself.";
const ACCESS_PAUSED = "Your access to this shop is paused.";
/**
 * While the shopper is deciding whether to take the rest of a part-cancelled order (F1, DR-149), no
 * rider collects anything: a collected stop cannot be undone, and it would stop the order being
 * cancelled if that is what they choose. The shop may still accept and pack in the meantime.
 */
const CHOICE_PENDING =
  "The shopper has been asked whether to deliver the rest of this order or cancel it. Wait for their answer before collecting these items.";

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);
const forbidden = (message: string) => new DomainError("FORBIDDEN", message);
const versionConflict = () => new DomainError("VERSION_CONFLICT", "This order changed since you opened it. Reload to see its current state.");

const isVendor = (actor: SliceActor): actor is VendorContext => "membershipId" in actor;
const actorOf = (actor: SliceActor): Actor => (isVendor(actor) ? { type: "VENDOR", id: actor.membershipId } : { type: "STAFF", id: actor.staffId });
const scopeOf = (actor: Actor, command: string, resourceId: string) => `${actor.type.toLowerCase()}:${actor.id}:${command}:${resourceId}`;

function requireCapability(staff: StaffIdentity, ...anyOf: Capability[]): void {
  if (!anyOf.some((capability) => can(staff.role, capability))) throw forbidden(ROLE_REFUSAL);
}

function requireReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) throw new DomainError("VALIDATION_ERROR", "Give a reason.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  return trimmed;
}

/**
 * Who may act on a slice, checked on plain reads before any lock or idempotency key, so a refusal
 * takes no lock and a replay by someone who has since lost the right is refused too.
 *
 * Staff need fulfillment.write. A shop acts only on its own slice: another shop's slice, a slice of
 * another order and a slice that does not exist all answer NOT_FOUND, so nothing is revealed across
 * shops. The shop's member must still be active, on the same credentials, in an approved shop.
 */
async function authorizeSlice(tx: Tx, actor: SliceActor, orderId: string, vendorOrderId: string): Promise<void> {
  if (!isVendor(actor)) requireCapability(actor, "fulfillment.write");
  if (!UUID.test(orderId) || !UUID.test(vendorOrderId)) throw notFound();
  const slice = await tx.vendorOrder.findUnique({ where: { id: vendorOrderId }, select: { orderId: true, sellerId: true } });
  if (!slice || slice.orderId !== orderId) throw notFound();
  if (!isVendor(actor)) return;
  if (slice.sellerId !== actor.sellerId) throw notFound();
  const member = await tx.sellerMembership.findUnique({
    where: { id: actor.membershipId },
    select: {
      isActive: true, sellerId: true, authUserId: true, credentialEpoch: true, mfaState: true,
      seller: { select: MAY_HANDLE_PAID_ORDERS_SELECT },
    },
  });
  const open =
    member?.isActive === true &&
    member.sellerId === actor.sellerId &&
    member.authUserId === actor.authUserId &&
    member.credentialEpoch === actor.credentialEpoch &&
    member.mfaState !== "RECOVERY_PENDING" &&
    mayHandlePaidOrders(member.seller);
  if (!open) throw forbidden(ACCESS_PAUSED);
}

/**
 * The shop's right to act, checked again where it cannot change under the command: after the order
 * (lockOrderAggregate) and, where the command takes them, its trips and stops, this locks the
 * shop's seller row (DR-011: sellers come last) and re-reads the shop and the member. A staff
 * suspension and a two-step reset both write under that seller lock, so whichever commits first is
 * seen here: the command is refused before it changes anything. Staff actors pass through; their
 * role was checked by authorizeSlice.
 */
async function revalidateVendor(tx: Tx, actor: SliceActor): Promise<void> {
  if (!isVendor(actor)) return;
  const [seller] = await lockSellers(tx, [actor.sellerId]);
  const member = await tx.sellerMembership.findUnique({
    where: { id: actor.membershipId },
    select: { isActive: true, sellerId: true, authUserId: true, credentialEpoch: true, mfaState: true },
  });
  const open =
    seller !== undefined &&
    mayHandlePaidOrders(seller) &&
    member?.isActive === true &&
    member.sellerId === actor.sellerId &&
    member.authUserId === actor.authUserId &&
    member.credentialEpoch === actor.credentialEpoch &&
    member.mfaState !== "RECOVERY_PENDING";
  if (!open) throw forbidden(ACCESS_PAUSED);
}

/** The slice, read after the order lock: it must be on the order's current revision. */
async function currentSlice(tx: Tx, order: Order, vendorOrderId: string): Promise<VendorOrder> {
  if (!UUID.test(vendorOrderId)) throw notFound();
  const slice = await tx.vendorOrder.findUnique({ where: { id: vendorOrderId } });
  if (!slice || slice.orderId !== order.id) throw notFound();
  if (slice.supersededAt || slice.snapshotRevision !== order.snapshotRevision) throw notAllowed("These items belong to an earlier version of the order.");
  return slice;
}

/** The slice's one stop that is not cancelled (scoped to orderId so PostgreSQL uses fulfillment_stops_order_id_id_idx). */
const activeStop = (tx: Tx, orderId: string, vendorOrderId: string) =>
  tx.fulfillmentStop.findFirst({ where: { orderId, vendorOrderId, state: { not: "CANCELLED" } } });

async function stepResult(tx: Tx, orderId: string, vendorOrderId: string): Promise<VendorOrderStepResult> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } });
  const slice = await tx.vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderId }, select: { state: true } });
  const stop = await activeStop(tx, orderId, vendorOrderId);
  return { orderId, orderVersion: order.version, vendorOrderId, state: slice.state, stopId: stop?.id ?? null, stopState: stop?.state ?? null };
}

const bumpOrder = (tx: Tx, orderId: string) => tx.order.update({ where: { id: orderId }, data: { version: { increment: 1 } } });

/**
 * Refuses to plan stops in a transaction that has not set the command timeouts: without them a
 * stuck lock would queue behind the order instead of failing fast (DR-011). PostgreSQL reports a
 * timeout that is switched off as 0.
 */
async function assertCommandTimeouts(tx: Tx): Promise<void> {
  const [timeouts] = await tx.$queryRaw<{ lock_timeout: string; statement_timeout: string }[]>`
    SELECT current_setting('lock_timeout') AS lock_timeout, current_setting('statement_timeout') AS statement_timeout`;
  const off = (setting: string | undefined) => setting === undefined || Number.parseInt(setting, 10) === 0;
  if (off(timeouts?.lock_timeout) || off(timeouts?.statement_timeout)) {
    throw new Error("ensureStopsForOrder: call setCommandTimeouts(tx) at the start of the transaction.");
  }
}

/**
 * Plans the pickups of a trip: one stop for each live slice of the order's current revision that
 * has no stop yet (a cancelled stop does not count), numbered on from the trip's last stop. A
 * shop's stop gets a fresh 4-digit rider pickup code, stored as a keyed hash and an encrypted
 * copy. BeautyBOX's own slice gets a stop without a code (spec §11.2: no code ceremony).
 * A shop's slice that is on hold gets none: its shop stopped taking orders before the payment was
 * confirmed and its items are about to be cancelled (orders/stopped-shops.ts, DR-219), so no rider
 * is sent there. A handover still waits for it: a live shop slice without a stop refuses it.
 *
 * What the caller must have done first, in this transaction:
 * 1. Set the command timeouts (setCommandTimeouts), so a stuck lock fails fast (DR-011). This is
 *    checked: without them the call throws.
 * 2. Locked the order and its slices (lockOrderAggregate) before any other row of the order. That
 *    lock is what makes the numbering and "no stop yet" safe. There is no dependable way to
 *    ask PostgreSQL whether this transaction holds a row lock, so this is enforced by taking the lock again here: nothing
 *    happens when the caller already holds it, and a caller that forgot it is still serialized
 *    (but may then have locked out of DR-011 order, which is the caller's fault to fix).
 * It then locks the order's trips and stops itself. Running it again adds nothing.
 */
export async function ensureStopsForOrder(tx: Tx, orderId: string, fulfillmentId: string): Promise<void> {
  await assertCommandTimeouts(tx);
  await lockOrderAggregate(tx, orderId);
  await lockFulfillmentsAndStops(tx, orderId);
  const fulfillment = await tx.fulfillment.findUnique({ where: { id: fulfillmentId }, select: { orderId: true } });
  if (!fulfillment || fulfillment.orderId !== orderId) throw notFound();
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { snapshotRevision: true } });
  const slices = await tx.vendorOrder.findMany({
    where: {
      orderId,
      snapshotRevision: order.snapshotRevision,
      supersededAt: null,
      state: { not: "CANCELLED_BEFORE_PICKUP" },
      NOT: { sellerType: "THIRD_PARTY", state: "ON_HOLD" },
      stops: { none: { orderId, state: { not: "CANCELLED" } } },
    },
    orderBy: { sliceIndex: "asc" },
    select: { id: true, sellerType: true },
  });
  if (slices.length === 0) return;
  const last = await tx.fulfillmentStop.aggregate({ where: { fulfillmentId }, _max: { sequence: true } });
  let sequence = last._max.sequence ?? 0;
  const at = now();
  await tx.fulfillmentStop.createMany({
    data: slices.map((slice) => {
      // The id comes first: the code's hash is bound to it.
      const id = randomUUID();
      const code = slice.sellerType === "THIRD_PARTY" ? generatePickupCode() : null;
      return {
        id,
        orderId,
        fulfillmentId,
        vendorOrderId: slice.id,
        sequence: ++sequence,
        pickupCodeHash: code ? hashPickupCode(id, code) : null,
        pickupCodeEncrypted: code ? encryptPickupCode(code) : null,
        createdAt: at,
        updatedAt: at,
      };
    }),
  });
}

/**
 * The shop (or Operations for it) accepts a paid slice: PAID_PENDING_ACCEPT -> ACCEPTED. The SLA
 * deadline is cleared, so the SLA check has nothing left to cancel. A replay with the same key
 * changes nothing and returns the slice as it stands.
 */
export async function acceptVendorOrder(
  actor: SliceActor,
  input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number },
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorOrderStepResult> {
  const by = actorOf(actor);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await authorizeSlice(tx, actor, input.orderId, input.vendorOrderId);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "vendor-order-accept", input.vendorOrderId),
      key: idempotencyKey,
      requestHash: requestHash("acceptVendorOrder", input),
    });
    if (claim.kind === "REPLAY") return stepResult(tx, input.orderId, input.vendorOrderId);
    const order = await lockOrderAggregate(tx, input.orderId);
    await revalidateVendor(tx, actor);
    if (order.version !== input.expectedOrderVersion) throw versionConflict();
    const slice = await currentSlice(tx, order, input.vendorOrderId);
    if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");
    if (slice.state !== "PAID_PENDING_ACCEPT") throw notAllowed("Only paid items that are waiting for the shop can be accepted.");
    const at = now();
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "ACCEPTED", acceptedAt: at, slaDeadlineAt: null, version: { increment: 1 }, updatedAt: at },
    });
    await bumpOrder(tx, order.id);
    await audit(tx, {
      actor: by,
      entityType: "vendor_order",
      entityId: slice.id,
      action: "VENDOR_ORDER_ACCEPTED",
      before: { orderId: order.id, state: slice.state },
      after: { orderId: order.id, state: "ACCEPTED" },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_order", resourceId: slice.id, responseStatus: 200 });
    return stepResult(tx, order.id, slice.id);
  });
}

/**
 * The shop (or Operations for it) has packed an accepted slice: the slice and its stop both move to
 * READY_FOR_PICKUP. Refused for BeautyBOX's own slice, which follows its order (DR-156).
 */
export async function markVendorOrderReady(
  actor: SliceActor,
  input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number },
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorOrderStepResult> {
  const by = actorOf(actor);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await authorizeSlice(tx, actor, input.orderId, input.vendorOrderId);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "vendor-order-ready", input.vendorOrderId),
      key: idempotencyKey,
      requestHash: requestHash("markVendorOrderReady", input),
    });
    if (claim.kind === "REPLAY") return stepResult(tx, input.orderId, input.vendorOrderId);
    const order = await lockOrderAggregate(tx, input.orderId);
    await lockFulfillmentsAndStops(tx, order.id);
    await revalidateVendor(tx, actor);
    if (order.version !== input.expectedOrderVersion) throw versionConflict();
    const slice = await currentSlice(tx, order, input.vendorOrderId);
    if (slice.sellerType !== "THIRD_PARTY") throw notAllowed(OWN_GOODS);
    if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");
    if (slice.state !== "ACCEPTED") throw notAllowed("Only accepted items can be marked ready for pickup.");
    const stop = await activeStop(tx, order.id, slice.id);
    if (!stop) throw notAllowed("No rider pickup is planned for these items yet.");
    if (stop.state !== "PENDING_PACK") throw notAllowed("These items are already marked ready.");
    const at = now();
    await tx.vendorOrder.update({
      where: { id: slice.id },
      data: { state: "READY_FOR_PICKUP", readyForPickupAt: at, version: { increment: 1 }, updatedAt: at },
    });
    await tx.fulfillmentStop.update({
      where: { id: stop.id },
      data: { state: "READY_FOR_PICKUP", readyAt: at, version: { increment: 1 }, updatedAt: at },
    });
    await bumpOrder(tx, order.id);
    await audit(tx, {
      actor: by,
      entityType: "vendor_order",
      entityId: slice.id,
      action: "VENDOR_ORDER_READY",
      before: { orderId: order.id, state: slice.state, stopId: stop.id, stopState: stop.state },
      after: { orderId: order.id, state: "READY_FOR_PICKUP", stopId: stop.id, stopState: "READY_FOR_PICKUP" },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "vendor_order", resourceId: slice.id, responseStatus: 200 });
    return stepResult(tx, order.id, slice.id);
  });
}

/**
 * A shop's stop that the rider can collect now: READY_FOR_PICKUP, with its READY_FOR_PICKUP slice,
 * on an order that is not waiting for the shopper's choice.
 */
async function collectableStop(tx: Tx, order: Order, vendorOrderId: string): Promise<{ slice: VendorOrder; stop: FulfillmentStop }> {
  const slice = await currentSlice(tx, order, vendorOrderId);
  if (slice.sellerType !== "THIRD_PARTY") throw notAllowed(OWN_GOODS);
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");
  if (order.shopperChoiceState === "PENDING") throw notAllowed(CHOICE_PENDING);
  const stop = await activeStop(tx, order.id, slice.id);
  if (!stop) throw notAllowed("No rider pickup is planned for these items yet.");
  if (stop.state === "COLLECTED") throw notAllowed("The rider has already collected these items.");
  if (stop.state !== "READY_FOR_PICKUP" || slice.state !== "READY_FOR_PICKUP") throw notAllowed("Mark these items ready before the rider collects them.");
  return { slice, stop };
}

/**
 * Stop COLLECTED (its stored code cleared), slice PICKED_UP. Stock stays COMMITTED until HAND_OVER.
 * A stop Operations collects before the shop marked it ready (opsPickupOverride) gets its ready
 * times here too, so the slice's history still shows it was packed before it was picked up.
 */
async function collectStop(
  tx: Tx,
  input: { order: Order; slice: VendorOrder; stop: FulfillmentStop; by: Actor; action: string; overrideReason: string | null; requestId: string | null },
): Promise<void> {
  const { order, slice, stop, by } = input;
  const at = now();
  await tx.fulfillmentStop.update({
    where: { id: stop.id },
    data: {
      state: "COLLECTED",
      pickupCodeEncrypted: null,
      readyAt: stop.readyAt ?? at,
      collectedAt: at,
      collectedByActorType: by.type,
      collectedByActorId: by.id,
      overrideReason: input.overrideReason,
      version: { increment: 1 },
      updatedAt: at,
    },
  });
  await tx.vendorOrder.update({
    where: { id: slice.id },
    data: { state: "PICKED_UP", readyForPickupAt: slice.readyForPickupAt ?? at, pickedUpAt: at, version: { increment: 1 }, updatedAt: at },
  });
  await bumpOrder(tx, order.id);
  await audit(tx, {
    actor: by,
    entityType: "fulfillment_stop",
    entityId: stop.id,
    action: input.action,
    before: { orderId: order.id, vendorOrderId: slice.id, stopState: stop.state, state: slice.state },
    after: { orderId: order.id, vendorOrderId: slice.id, stopState: "COLLECTED", state: "PICKED_UP" },
    reason: input.overrideReason,
    requestId: input.requestId,
  });
}

function wrongCode(attemptsLeft: number): DomainError {
  const message =
    attemptsLeft > 0
      ? `That code is not right. ${attemptsLeft} ${attemptsLeft === 1 ? "try" : "tries"} left.`
      : "That code is not right. This pickup is now locked: BeautyBOX Operations will confirm it.";
  return new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field: "code", message }] });
}

/**
 * The shop types the 4-digit code the rider says at the counter. The right code records that the
 * goods changed hands: the stop is COLLECTED, its stored code is cleared and the slice is PICKED_UP.
 *
 * A wrong code is counted on the stop, and that count is committed before the error is thrown, so a
 * refusal never rolls a guess back. The fifth wrong code locks the stop for good and is audited
 * (STOP_PICKUP_CODE_LOCKED) for Operations, who then use opsPickupOverride. A locked stop refuses
 * every code, the right one included. A code that is not four digits is refused as a typing mistake
 * and is not counted: it could never have been right.
 *
 * The same request sent twice (one idempotency key) is one guess. The key's request hash holds a
 * keyed hash of the code, never the code.
 */
export async function confirmStopPickupByCode(
  actor: VendorContext,
  input: { orderId: string; vendorOrderId: string; code: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorOrderStepResult> {
  const by = actorOf(actor);
  const code = input.code.replace(/\s+/g, "");
  const outcome = await transaction(async (tx): Promise<{ wrong: false; result: VendorOrderStepResult } | { wrong: true; attemptsLeft: number }> => {
    await setCommandTimeouts(tx);
    await authorizeSlice(tx, actor, input.orderId, input.vendorOrderId);
    if (!FOUR_DIGITS.test(code)) {
      const message = "Enter the 4-digit code the rider gives you.";
      throw new DomainError("VALIDATION_ERROR", message, { fieldErrors: [{ field: "code", message }] });
    }
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "stop-pickup", input.vendorOrderId),
      key: idempotencyKey,
      requestHash: requestHash("confirmStopPickupByCode", {
        orderId: input.orderId,
        vendorOrderId: input.vendorOrderId,
        codeMac: hashPickupCode(input.vendorOrderId, code),
      }),
    });
    if (claim.kind === "REPLAY") {
      if (claim.responseStatus === 200) return { wrong: false, result: await stepResult(tx, input.orderId, input.vendorOrderId) };
      const guessed = await tx.fulfillmentStop.findUnique({ where: { id: claim.resourceId }, select: { pickupCodeAttempts: true } });
      return { wrong: true, attemptsLeft: Math.max(0, MAX_PICKUP_CODE_ATTEMPTS - (guessed?.pickupCodeAttempts ?? MAX_PICKUP_CODE_ATTEMPTS)) };
    }
    const order = await lockOrderAggregate(tx, input.orderId);
    await lockFulfillmentsAndStops(tx, order.id);
    await revalidateVendor(tx, actor);
    const { slice, stop } = await collectableStop(tx, order, input.vendorOrderId);
    if (stop.pickupCodeLockedAt !== null || stop.pickupCodeAttempts >= MAX_PICKUP_CODE_ATTEMPTS) {
      throw notAllowed("This pickup is locked after too many wrong codes. BeautyBOX Operations will confirm it.");
    }
    if (!stop.pickupCodeHash) throw notAllowed("This pickup has no code. Ask BeautyBOX Operations to confirm it.");

    if (!verifyPickupCodeHash(stop.id, code, stop.pickupCodeHash)) {
      const at = now();
      const attempts = stop.pickupCodeAttempts + 1;
      const locked = attempts >= MAX_PICKUP_CODE_ATTEMPTS;
      await tx.fulfillmentStop.update({
        where: { id: stop.id },
        data: { pickupCodeAttempts: attempts, ...(locked ? { pickupCodeLockedAt: at } : {}), version: { increment: 1 }, updatedAt: at },
      });
      if (locked) {
        await audit(tx, {
          actor: by,
          entityType: "fulfillment_stop",
          entityId: stop.id,
          action: "STOP_PICKUP_CODE_LOCKED",
          after: { orderId: order.id, vendorOrderId: slice.id, attempts },
          reason: "Five wrong rider pickup codes were entered. Operations must confirm this pickup.",
          requestId,
        });
      }
      await completeIdempotencyKey(tx, claim.recordId, { resourceType: "fulfillment_stop", resourceId: stop.id, responseStatus: 422 });
      // Returned, not thrown: the transaction commits the count, and the error is raised after it.
      return { wrong: true, attemptsLeft: MAX_PICKUP_CODE_ATTEMPTS - attempts };
    }

    await collectStop(tx, { order, slice, stop, by, action: "STOP_PICKED_UP", overrideReason: null, requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "fulfillment_stop", resourceId: stop.id, responseStatus: 200 });
    return { wrong: false, result: await stepResult(tx, order.id, slice.id) };
  });
  if (outcome.wrong) throw wrongCode(outcome.attemptsLeft);
  return outcome.result;
}

/**
 * A shop's stop Operations may collect without the code: packed or not, as long as the shop
 * accepted the slice and the order is not waiting for the shopper's choice.
 */
async function overridableStop(tx: Tx, order: Order, vendorOrderId: string): Promise<{ slice: VendorOrder; stop: FulfillmentStop }> {
  const slice = await currentSlice(tx, order, vendorOrderId);
  if (slice.sellerType !== "THIRD_PARTY") throw notAllowed(OWN_GOODS);
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");
  if (order.shopperChoiceState === "PENDING") throw notAllowed(CHOICE_PENDING);
  const stop = await activeStop(tx, order.id, slice.id);
  if (!stop) throw notAllowed("No rider pickup is planned for these items yet.");
  if (stop.state === "COLLECTED") throw notAllowed("The rider has already collected these items.");
  const packed = stop.state === "READY_FOR_PICKUP" && slice.state === "READY_FOR_PICKUP";
  const accepted = stop.state === "PENDING_PACK" && slice.state === "ACCEPTED";
  if (!packed && !accepted) throw notAllowed("The shop must accept these items before the rider collects them.");
  return { slice, stop };
}

/**
 * Operations records a pickup without the code (the shop's phone is offline, or the code is
 * locked): the stop is COLLECTED by the staff member with the reason kept on it, the stored code
 * is cleared and the slice is PICKED_UP. The stop may be ready for pickup (READY_FOR_PICKUP) or
 * still being packed (PENDING_PACK, slice ACCEPTED): the rider is at the counter with the goods, so
 * an unpacked stop is marked ready and collected in this one audited step. A slice the shop has
 * not accepted yet is refused; Operations can accept it for the shop first (acceptVendorOrder).
 */
export async function opsPickupOverride(
  staff: StaffIdentity,
  input: { orderId: string; vendorOrderId: string; expectedOrderVersion: number; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<VendorOrderStepResult> {
  requireCapability(staff, "fulfillment.write");
  const reason = requireReason(input.reason);
  const by: Actor = { type: "STAFF", id: staff.staffId };
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await authorizeSlice(tx, staff, input.orderId, input.vendorOrderId);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "stop-pickup-override", input.vendorOrderId),
      key: idempotencyKey,
      requestHash: requestHash("opsPickupOverride", input),
    });
    if (claim.kind === "REPLAY") return stepResult(tx, input.orderId, input.vendorOrderId);
    const order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedOrderVersion) throw versionConflict();
    await lockFulfillmentsAndStops(tx, order.id);
    const { slice, stop } = await overridableStop(tx, order, input.vendorOrderId);
    await collectStop(tx, { order, slice, stop, by, action: "OPS_PICKUP_OVERRIDE", overrideReason: reason, requestId });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "fulfillment_stop", resourceId: stop.id, responseStatus: 200 });
    return stepResult(tx, order.id, slice.id);
  });
}

async function splitResult(tx: Tx, orderId: string, fulfillmentId: string): Promise<SplitOverrideResult> {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } });
  const fulfillment = await tx.fulfillment.findUniqueOrThrow({ where: { id: fulfillmentId }, select: { sequence: true } });
  const stops = await tx.fulfillmentStop.findMany({ where: { fulfillmentId }, orderBy: { sequence: "asc" }, select: { id: true } });
  return { orderId, orderVersion: order.version, fulfillmentId, sequence: fulfillment.sequence, stopIds: stops.map((s) => s.id) };
}

/**
 * Operations splits an order into another rider trip: a new fulfillment (the next sequence, with
 * the reason) takes the named slices' stops, renumbered from 1. Only stops the rider has not
 * collected can move, only from a trip that has not left, and every trip they leave must keep at
 * least one stop.
 */
export async function splitOverrideFulfillment(
  staff: StaffIdentity,
  input: { orderId: string; expectedOrderVersion: number; vendorOrderIds: string[]; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<SplitOverrideResult> {
  requireCapability(staff, "fulfillment.write");
  const reason = requireReason(input.reason);
  const sliceIds = [...new Set(input.vendorOrderIds)].sort();
  if (sliceIds.length === 0) {
    throw new DomainError("VALIDATION_ERROR", "Choose the shops to move to another trip.", { fieldErrors: [{ field: "vendorOrderIds", message: "Required." }] });
  }
  if (!UUID.test(input.orderId)) throw notFound();
  const by: Actor = { type: "STAFF", id: staff.staffId };
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "split-override", input.orderId),
      key: idempotencyKey,
      requestHash: requestHash("splitOverrideFulfillment", { ...input, vendorOrderIds: sliceIds }),
    });
    if (claim.kind === "REPLAY") return splitResult(tx, input.orderId, claim.resourceId);
    const order = await lockOrderAggregate(tx, input.orderId);
    if (order.version !== input.expectedOrderVersion) throw versionConflict();
    await lockFulfillmentsAndStops(tx, order.id);
    if (order.state === "CANCELLED") throw notAllowed("This order was cancelled.");

    const fulfillments = await tx.fulfillment.findMany({ where: { orderId: order.id }, orderBy: { sequence: "asc" } });
    // Stops still to be served: not cancelled themselves, and their slice not cancelled before pickup.
    const stops = await tx.fulfillmentStop.findMany({
      where: { orderId: order.id, state: { not: "CANCELLED" }, vendorOrder: { state: { not: "CANCELLED_BEFORE_PICKUP" } } },
    });
    const moving: FulfillmentStop[] = [];
    for (const id of sliceIds) {
      const slice = await currentSlice(tx, order, id);
      if (slice.state === "CANCELLED_BEFORE_PICKUP") throw notAllowed("One of these shops' items were cancelled.");
      const stop = stops.find((s) => s.vendorOrderId === slice.id);
      if (!stop) throw notAllowed("No rider pickup is planned for one of these shops.");
      if (stop.state === "COLLECTED") throw notAllowed("The rider has already collected one of these shops' items.");
      moving.push(stop);
    }
    const movingIds = new Set(moving.map((s) => s.id));
    const sequenceOf = new Map(fulfillments.map((f) => [f.id, f.sequence]));
    for (const sourceId of new Set(moving.map((s) => s.fulfillmentId))) {
      const source = fulfillments.find((f) => f.id === sourceId)!;
      if (source.state !== "UNASSIGNED" && source.state !== "ASSIGNED") throw notAllowed("That trip has already left with the rider.");
      if (!stops.some((s) => s.fulfillmentId === sourceId && !movingIds.has(s.id))) {
        throw notAllowed("Leave at least one shop on the original trip.");
      }
    }
    // Trip order, then stop order: the new trip keeps the pickups in the order they had.
    moving.sort((a, b) => sequenceOf.get(a.fulfillmentId)! - sequenceOf.get(b.fulfillmentId)! || a.sequence - b.sequence);

    const at = now();
    const sequence = Math.max(0, ...fulfillments.map((f) => f.sequence)) + 1;
    const created = await tx.fulfillment.create({ data: { orderId: order.id, sequence, splitReason: reason, createdAt: at, updatedAt: at } });
    for (const [index, stop] of moving.entries()) {
      await tx.fulfillmentStop.update({
        where: { id: stop.id },
        data: { fulfillmentId: created.id, sequence: index + 1, version: { increment: 1 }, updatedAt: at },
      });
    }
    await bumpOrder(tx, order.id);
    await audit(tx, {
      actor: by,
      entityType: "order",
      entityId: order.id,
      action: "SPLIT_OVERRIDE",
      before: { fulfillments: fulfillments.length },
      after: { fulfillmentId: created.id, sequence, vendorOrderIds: moving.map((s) => s.vendorOrderId), stopIds: moving.map((s) => s.id) },
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "fulfillment", resourceId: created.id, responseStatus: 200 });
    return splitResult(tx, order.id, created.id);
  });
}

/**
 * Marks or clears "held at the hub" on one rider trip (DR-174: the bag waits at BeautyBOX and goes
 * out first). Setting the value it already has changes nothing and writes no audit record.
 */
export async function setFulfillmentHeldAtHub(
  staff: StaffIdentity,
  input: { orderId: string; fulfillmentId: string; held: boolean; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<HeldAtHubResult> {
  requireCapability(staff, "fulfillment.write");
  const reason = requireReason(input.reason);
  if (!UUID.test(input.orderId) || !UUID.test(input.fulfillmentId)) throw notFound();
  const by: Actor = { type: "STAFF", id: staff.staffId };
  const view = async (tx: Tx): Promise<HeldAtHubResult> => {
    const order = await tx.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { version: true } });
    const fulfillment = await tx.fulfillment.findUniqueOrThrow({ where: { id: input.fulfillmentId }, select: { heldAtHub: true } });
    return { orderId: input.orderId, orderVersion: order.version, fulfillmentId: input.fulfillmentId, heldAtHub: fulfillment.heldAtHub };
  };
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "held-at-hub", input.fulfillmentId),
      key: idempotencyKey,
      requestHash: requestHash("setFulfillmentHeldAtHub", input),
    });
    if (claim.kind === "REPLAY") return view(tx);
    const order = await lockOrderAggregate(tx, input.orderId);
    await lockFulfillmentsAndStops(tx, order.id);
    const fulfillment = await tx.fulfillment.findUnique({ where: { id: input.fulfillmentId } });
    if (!fulfillment || fulfillment.orderId !== order.id) throw notFound();
    if (fulfillment.heldAtHub !== input.held) {
      if (input.held && fulfillment.state === "DELIVERED") throw notAllowed("This trip is already delivered.");
      await tx.fulfillment.update({ where: { id: fulfillment.id }, data: { heldAtHub: input.held, version: { increment: 1 } } });
      await bumpOrder(tx, order.id);
      await audit(tx, {
        actor: by,
        entityType: "fulfillment",
        entityId: fulfillment.id,
        action: "FULFILLMENT_HELD_AT_HUB_CHANGED",
        before: { orderId: order.id, heldAtHub: fulfillment.heldAtHub },
        after: { orderId: order.id, heldAtHub: input.held },
        reason,
        requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "fulfillment", resourceId: fulfillment.id, responseStatus: 200 });
    return view(tx);
  });
}

/**
 * A complaint about an order pauses the payouts of its shops (DR-175), and settling it lets them
 * go again. Needs fulfillment.write or refunds.approve.
 *
 * Pausing sets orders.complaint_payout_hold_active; releasing clears it. Either way each shop's
 * hold is then worked out again by recomputeSellerPayoutHold (payouts/hold.ts), the one place that
 * decides it: a shop stays on hold while any paused order has a live slice of it, while a member
 * is in a two-step verification reset (RECOVERY_PENDING), or while it had a manual hold before
 * these began; it comes off only when none is left. Pausing evaluates every third-party shop with
 * a live slice on the order. Releasing evaluates every third-party shop that ever had a slice on
 * the order, so a shop whose slice was cancelled after the pause is not left on hold.
 *
 * Locks: order -> vendor_orders -> sellers (ascending id, all of them before the first
 * evaluation). The seller lock is what makes two releases, a pause and a release, or a release and
 * a two-step recovery of one shop come out right: each reads the other's result only after it
 * holds the shop.
 */
export async function setOrderComplaintPayoutPause(
  staff: StaffIdentity,
  input: { orderId: string; paused: boolean; reason: string },
  idempotencyKey: string,
  requestId: string | null,
): Promise<ComplaintPauseResult> {
  requireCapability(staff, "fulfillment.write", "refunds.approve");
  const reason = requireReason(input.reason);
  if (!UUID.test(input.orderId)) throw notFound();
  const by: Actor = { type: "STAFF", id: staff.staffId };
  const thirdPartySlices = (tx: Tx) =>
    tx.vendorOrder.findMany({
      where: { orderId: input.orderId, sellerType: "THIRD_PARTY" },
      select: { sellerId: true, snapshotRevision: true, supersededAt: true, state: true },
    });
  const view = async (tx: Tx): Promise<ComplaintPauseResult> => {
    const order = await tx.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { version: true, complaintPayoutHoldActive: true } });
    const sellerIds = [...new Set((await thirdPartySlices(tx)).map((s) => s.sellerId))];
    const sellers = await tx.seller.findMany({ where: { id: { in: sellerIds } }, orderBy: { id: "asc" }, select: { id: true, payoutHoldActive: true } });
    return {
      orderId: input.orderId,
      orderVersion: order.version,
      complaintPayoutHoldActive: order.complaintPayoutHoldActive,
      sellers: sellers.map((s) => ({ sellerId: s.id, payoutHoldActive: s.payoutHoldActive })),
    };
  };
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: scopeOf(by, "complaint-payout-pause", input.orderId),
      key: idempotencyKey,
      requestHash: requestHash("setOrderComplaintPayoutPause", input),
    });
    if (claim.kind === "REPLAY") return view(tx);
    const order = await lockOrderAggregate(tx, input.orderId);
    const slices = await thirdPartySlices(tx);
    const live = slices.filter((s) => s.snapshotRevision === order.snapshotRevision && s.supersededAt === null && s.state !== "CANCELLED_BEFORE_PICKUP");
    const sellers = await lockSellers(tx, (input.paused ? live : slices).map((s) => s.sellerId));

    if (order.complaintPayoutHoldActive !== input.paused) {
      await tx.order.update({ where: { id: order.id }, data: { complaintPayoutHoldActive: input.paused, version: { increment: 1 } } });
    }
    // The order's flag is written first: the evaluation below reads it.
    const held: string[] = [];
    const released: string[] = [];
    const keptOnHold: string[] = [];
    for (const seller of sellers) {
      const hold = await recomputeSellerPayoutHold(tx, seller.id, {
        actor: by,
        cause: input.paused ? "COMPLAINT_PAUSED" : "COMPLAINT_RELEASED",
        reason,
        requestId,
      });
      if (!hold.before && hold.after) held.push(seller.id);
      else if (hold.before && !hold.after) released.push(seller.id);
      else if (!input.paused && hold.after) keptOnHold.push(seller.id);
    }
    await audit(tx, {
      actor: by,
      entityType: "order",
      entityId: order.id,
      action: "ORDER_COMPLAINT_PAYOUT_PAUSE",
      before: { complaintPayoutHoldActive: order.complaintPayoutHoldActive },
      after: { complaintPayoutHoldActive: input.paused, sellersHeld: held, sellersReleased: released, sellersKeptOnHold: keptOnHold },
      reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "order", resourceId: order.id, responseStatus: 200 });
    return view(tx);
  });
}

const mapUrl = (lat: number, lng: number) => `https://www.google.com/maps/search/?api=1&query=${lat.toFixed(6)},${lng.toFixed(6)}`;

function briefText(brief: Omit<DispatchBrief, "text">, totalTrips: number, choicePending: boolean): string {
  const lines = [`BeautyBOX delivery ${brief.orderReference}`];
  if (choicePending) {
    lines.push("", "ON HOLD: the shopper is deciding whether to receive the rest of this order or cancel it.", "Do not collect anything until BeautyBOX Operations confirms.");
  }
  for (const trip of brief.trips) {
    lines.push("", `Trip ${trip.sequence}${totalTrips > 1 ? ` of ${totalTrips}` : ""}${trip.riderReference ? ` - Rider: ${trip.riderReference}` : ""}`);
    if (trip.heldAtHub) lines.push("Held at BeautyBOX: this bag goes out first.");
    for (const [index, stop] of trip.stops.entries()) {
      lines.push("", `Pickup ${index + 1}: ${stop.shopName}`);
      if (stop.pickup) lines.push(stop.pickup.addressText, `Map: ${stop.pickup.mapUrl}`);
      lines.push(`Shop order: ${stop.vendorOrderReference}`);
      if (stop.state === "COLLECTED") lines.push("Already collected.");
      else if (choicePending) lines.push("On hold: do not collect yet.");
      else if (stop.pickupCode) lines.push(`Pickup code: ${stop.pickupCode.spaced}`, "Say this code at the shop counter.");
      else if (stop.pickupCodeLocked) lines.push("Code locked: BeautyBOX Operations confirms this pickup.");
      else if (stop.sellerType === "FIRST_PARTY") lines.push("No code needed.");
    }
  }
  if (brief.recipient) {
    lines.push("", `Deliver to: ${brief.recipient.name}, ${brief.recipient.phone}`);
    if (brief.recipient.landmark) lines.push(`Landmark: ${brief.recipient.landmark}`);
    if (brief.recipient.instructions) lines.push(`Note: ${brief.recipient.instructions}`);
    lines.push(`Map: ${brief.recipient.mapUrl}`);
  }
  return lines.join("\n");
}

/**
 * The dispatch brief Operations sends the rider: every trip that is not delivered yet, its stops
 * in order with where to collect, and the delivery details. The stop of a slice cancelled before
 * pickup is left out: there is nothing to collect there. A shop's stop that is still to be
 * collected shows its rider pickup code, spaced for reading aloud; the stored code is decrypted
 * for those stops only, never for a collected, locked or BeautyBOX stop. While the order waits for
 * the shopper's choice (shopperChoiceState PENDING) no code is decrypted or shown at all, and the
 * text says the order is on hold: both pickup commands refuse until the shopper answers. A cancelled
 * order has no brief at all (ACTION_NOT_ALLOWED). Needs fulfillment.write. Reads only, and writes
 * nothing to any log.
 */
export async function getDispatchBrief(staff: StaffIdentity, orderId: string): Promise<DispatchBrief> {
  requireCapability(staff, "fulfillment.write");
  if (!UUID.test(orderId)) throw notFound();
  const order = await db().order.findUnique({
    where: { id: orderId },
    select: {
      id: true, reference: true, state: true, shopperChoiceState: true, originLocationId: true, deliveryQuoteId: true,
      recipientName: true, recipientPhone: true, landmark: true, instructions: true, destinationLat: true, destinationLng: true,
    },
  });
  if (!order) throw notFound();
  // A cancelled order has nothing to collect or deliver: no stop, address or pickup code is shown.
  if (order.state === "CANCELLED") throw notAllowed("This order was cancelled. There is nothing to dispatch.");
  const choicePending = order.shopperChoiceState === "PENDING";
  const totalTrips = await db().fulfillment.count({ where: { orderId } });
  const fulfillments = await db().fulfillment.findMany({
    where: { orderId, state: { not: "DELIVERED" } },
    orderBy: { sequence: "asc" },
    include: {
      stops: {
        where: { state: { not: "CANCELLED" }, vendorOrder: { state: { not: "CANCELLED_BEFORE_PICKUP" } } },
        orderBy: { sequence: "asc" },
        include: { vendorOrder: { select: { reference: true, sellerId: true, sellerType: true, seller: { select: { name: true } } } } },
      },
    },
  });

  // Where each shop's goods are collected: the origin its delivery leg was quoted from, else the
  // shop's own approved location; BeautyBOX's own goods leave from the order's origin.
  const slices = fulfillments.flatMap((f) => f.stops.map((s) => s.vendorOrder));
  const shopIds = [...new Set(slices.filter((s) => s.sellerType === "THIRD_PARTY").map((s) => s.sellerId))];
  const legs = await db().deliveryQuoteLeg.findMany({ where: { quoteId: order.deliveryQuoteId, sellerId: { in: shopIds } }, select: { sellerId: true, originLocationId: true } });
  const quoted = new Map(legs.map((leg) => [leg.sellerId, leg.originLocationId]));
  const locations = await db().dispatchLocation.findMany({
    where: {
      OR: [
        { id: { in: [order.originLocationId, ...quoted.values()] } },
        { sellerId: { in: shopIds.filter((id) => !quoted.has(id)) }, isActive: true, approvalState: "APPROVED" },
      ],
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, sellerId: true, label: true, addressText: true, lat: true, lng: true },
  });
  const pickupFor = (slice: { sellerId: string; sellerType: SellerType }): DispatchBriefStop["pickup"] => {
    const location =
      slice.sellerType === "FIRST_PARTY"
        ? locations.find((l) => l.id === order.originLocationId)
        : quoted.has(slice.sellerId)
          ? locations.find((l) => l.id === quoted.get(slice.sellerId))
          : locations.find((l) => l.sellerId === slice.sellerId);
    if (!location) return null;
    const lat = Number(location.lat);
    const lng = Number(location.lng);
    return { label: location.label, addressText: location.addressText, lat, lng, mapUrl: mapUrl(lat, lng) };
  };

  const trips: DispatchBrief["trips"] = fulfillments.map((fulfillment) => ({
    fulfillmentId: fulfillment.id,
    sequence: fulfillment.sequence,
    state: fulfillment.state,
    riderReference: fulfillment.riderReference,
    heldAtHub: fulfillment.heldAtHub,
    splitReason: fulfillment.splitReason,
    stops: fulfillment.stops.map((stop): DispatchBriefStop => {
      const locked = stop.pickupCodeLockedAt !== null || stop.pickupCodeAttempts >= MAX_PICKUP_CODE_ATTEMPTS;
      const uncollected = stop.state === "PENDING_PACK" || stop.state === "READY_FOR_PICKUP";
      const showCode = !choicePending && stop.vendorOrder.sellerType === "THIRD_PARTY" && uncollected && !locked && stop.pickupCodeEncrypted !== null;
      const code = showCode ? decryptPickupCode(stop.pickupCodeEncrypted!) : null;
      return {
        stopId: stop.id,
        sequence: stop.sequence,
        state: stop.state,
        vendorOrderId: stop.vendorOrderId,
        vendorOrderReference: stop.vendorOrder.reference,
        sellerId: stop.vendorOrder.sellerId,
        sellerType: stop.vendorOrder.sellerType,
        shopName: stop.vendorOrder.seller.name,
        pickup: pickupFor(stop.vendorOrder),
        pickupCode: code ? { spaced: formatSpacedPickupCode(code), ariaLabel: pickupCodeAriaLabel(code) } : null,
        pickupCodeLocked: stop.vendorOrder.sellerType === "THIRD_PARTY" && uncollected && locked,
      };
    }),
  }));

  const recipient = can(staff.role, "orders.readContact")
    ? {
        name: order.recipientName,
        phone: order.recipientPhone,
        landmark: order.landmark,
        instructions: order.instructions,
        mapUrl: mapUrl(Number(order.destinationLat), Number(order.destinationLng)),
      }
    : null;
  const brief = { orderId: order.id, orderReference: order.reference, recipient, trips };
  return { ...brief, text: briefText(brief, totalTrips, choicePending) };
}
