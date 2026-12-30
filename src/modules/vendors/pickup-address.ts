import "server-only";
import type { DispatchLocation, DispatchLocationChange } from "@/generated/prisma/client";
import { audit } from "@/modules/audit/audit";
import { isInsideCoverage, parseCoverage } from "@/modules/delivery/coverage";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { currentSettings } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { canonicalJson, hashToken, sha256Hex } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import type { PickupAddress, VendorPickupAddressInput } from "@/server/http/vendor-schemas";
import { pickupAddress as pickupAddressSchema } from "@/server/http/vendor-schemas";
import type { VendorContext } from "./identity";
import { queueSecurityNotices } from "./notice-recipients";
import { issueStepUpChallenge, verifyAndConsumeStepUpChallenge, verifyStepUpChallenge } from "./step-up";

// A seller moves the shop's pickup address (spec 4.1 "Relocated", DR-213). The seller proves it is them with
// an e-mailed code tied to the exact new address; the request then waits for BeautyBOX Operations. Only an
// approval (src/modules/staff/pickup-address.ts) updates the shop's one dispatch location, in place, and bumps
// its version, which retires every delivery quote made from the old pin. Until then the current address stays in use.

export const PICKUP_ADDRESS_ACTION = "VENDOR_PICKUP_ADDRESS";

const copy = {
  notApproved: "Only the owner of an approved shop can move the pickup address.",
  noLocation: "This shop has no pickup address to move.",
  same: "That is already your pickup address.",
  waiting: "A change is already waiting for BeautyBOX. Cancel it first to ask for another.",
  outside: "Choose a pin inside the delivery area.",
  stale: "Your pickup address changed. Reload and try again.",
} as const;

export type PickupAddressView = {
  id: string;
  label: string;
  addressText: string;
  lat: number;
  lng: number;
  state: "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
  decisionNote: string | null;
  decidedAt: string | null;
  version: number;
  createdAt: string;
};
export type VendorPickupAddress = {
  current: { label: string; addressText: string; lat: number; lng: number; version: number } | null;
  /** The request waiting for BeautyBOX, if any. */
  pending: PickupAddressView | null;
  /** The last request BeautyBOX decided, kept so a refusal and its reason can be read. */
  lastDecision: PickupAddressView | null;
};

const six = (value: number | { toString(): string }) => Number(Number(value).toFixed(6));
const normalize = (address: PickupAddress): PickupAddress => ({
  label: address.label.trim(), addressText: address.addressText.trim(), lat: six(address.lat), lng: six(address.lng),
});

export function pickupAddressView(row: DispatchLocationChange): PickupAddressView {
  return {
    id: row.id, label: row.label, addressText: row.addressText, lat: Number(row.lat), lng: Number(row.lng),
    state: row.state as PickupAddressView["state"], decisionNote: row.decisionNote, decidedAt: row.decidedAt?.toISOString() ?? null,
    version: row.version, createdAt: row.createdAt.toISOString(),
  };
}

const sameAddress = (location: Pick<DispatchLocation, "label" | "addressText" | "lat" | "lng">, address: PickupAddress) =>
  location.label === address.label && location.addressText === address.addressText &&
  six(Number(location.lat)) === address.lat && six(Number(location.lng)) === address.lng;

function bind(sellerId: string, locationVersion: number, address: PickupAddress) {
  return {
    action: PICKUP_ADDRESS_ACTION, resourceId: sellerId, expectedVersion: locationVersion,
    // Only a fingerprint is bound, so the code cannot be spent on any other address.
    payload: { fingerprint: hashToken("vendor-pickup-address\n" + canonicalJson(address)) },
  };
}

async function assertInsideCoverage(address: PickupAddress) {
  const settings = await currentSettings();
  const tariff = await db().tariff.findUniqueOrThrow({ where: { id: settings.activeTariffId } });
  if (!isInsideCoverage({ lat: address.lat, lng: address.lng }, parseCoverage(tariff.coverageRules))) {
    throw new DomainError("OUTSIDE_COVERAGE", "Your pickup address is outside our delivery area.", {
      fieldErrors: [{ field: "address", message: copy.outside }],
    });
  }
}

function assertOwnerOfApprovedShop(ctx: VendorContext) {
  if (ctx.role !== "OWNER" || ctx.sellerStatus !== "APPROVED") throw new DomainError("FORBIDDEN", copy.notApproved);
}

async function activeLocation(sellerId: string) {
  return db().dispatchLocation.findFirst({ where: { sellerId, isActive: true }, orderBy: { createdAt: "asc" } });
}

/** The shop's pickup address and the state of any request to move it. */
export async function getVendorPickupAddress(ctx: VendorContext): Promise<VendorPickupAddress> {
  const [location, pending, lastDecision] = await Promise.all([
    activeLocation(ctx.sellerId),
    db().dispatchLocationChange.findFirst({ where: { sellerId: ctx.sellerId, state: "PENDING" } }),
    db().dispatchLocationChange.findFirst({
      where: { sellerId: ctx.sellerId, state: { in: ["APPROVED", "REJECTED"] } }, orderBy: [{ decidedAt: "desc" }, { id: "desc" }],
    }),
  ]);
  return {
    current: location
      ? { label: location.label, addressText: location.addressText, lat: Number(location.lat), lng: Number(location.lng), version: location.version }
      : null,
    pending: pending ? pickupAddressView(pending) : null,
    lastDecision: lastDecision ? pickupAddressView(lastDecision) : null,
  };
}

type Edit = { expectedVersion: number; address: PickupAddress };

/** Refuses what could never be sent, so no code is e-mailed for it. Returns the location the code is tied to. */
async function checkEdit(ctx: VendorContext, input: Edit) {
  assertOwnerOfApprovedShop(ctx);
  const parsed = pickupAddressSchema.safeParse(input.address);
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the pickup address.");
  const address = normalize(parsed.data);
  const location = await activeLocation(ctx.sellerId);
  if (!location) throw new DomainError("ACTION_NOT_ALLOWED", copy.noLocation);
  if (location.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", copy.stale);
  if (sameAddress(location, address)) throw new DomainError("ACTION_NOT_ALLOWED", copy.same);
  if (await db().dispatchLocationChange.count({ where: { sellerId: ctx.sellerId, state: "PENDING" } })) {
    throw new DomainError("ACTION_NOT_ALLOWED", copy.waiting);
  }
  await assertInsideCoverage(address);
  return { address, location };
}

/** E-mails a 6-digit code tied to this exact new address and the location version it was asked against. */
export async function issuePickupAddressStepUp(ctx: VendorContext, input: Edit) {
  const { address, location } = await checkEdit(ctx, input);
  const { expiresAt, ...challenge } = await issueStepUpChallenge(ctx, bind(ctx.sellerId, location.version, address));
  return { ...challenge, expiresAt: expiresAt.toISOString() };
}

/** Asks BeautyBOX to move the pickup address. The code is spent here; the current address stays in use until it is confirmed. */
export async function requestPickupAddressChange(
  ctx: VendorContext,
  input: Omit<VendorPickupAddressInput, "expectedSellerId">,
  idempotencyKey: string,
  requestId: string | null,
): Promise<PickupAddressView> {
  const parsed = pickupAddressSchema.safeParse(input.address);
  if (!parsed.success) throw new DomainError("VALIDATION_ERROR", "Check the pickup address.");
  const address = normalize(parsed.data);
  // The code was issued against this version of the location, so the version the seller names is the binding.
  const binding = bind(ctx.sellerId, input.expectedVersion, address);
  const challenge = { ...binding, challengeId: input.stepUp.challengeId };
  const scope = `vendor:${ctx.sellerId}:${ctx.membershipId}:pickup-address`;
  const hash = requestHash("requestPickupAddressChange", challenge);
  // A committed retry must not spend the code twice. A wrong guess, on the other hand, counts even when the
  // request rolls back, so the proof is verified before the transaction.
  const prior = await db().idempotencyRecord.findUnique({ where: { scope_keyHash: { scope, keyHash: sha256Hex(idempotencyKey) } } });
  if (prior) {
    if (prior.requestHash !== hash || !prior.resourceId) throw new DomainError("IDEMPOTENCY_CONFLICT", "The request key is already in use.");
    const row = await db().dispatchLocationChange.findFirst({ where: { id: prior.resourceId, sellerId: ctx.sellerId } });
    if (!row) throw notFound();
    return pickupAddressView(row);
  }
  // Only after a retry has been recognised: a request already made must not be refused for being made.
  await checkEdit(ctx, input);
  const proof = await verifyStepUpChallenge(ctx, { ...challenge, otp: input.stepUp.code });
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, { scope, key: idempotencyKey, requestHash: hash });
    if (claim.kind === "REPLAY") {
      const row = await tx.dispatchLocationChange.findFirst({ where: { id: claim.resourceId, sellerId: ctx.sellerId } });
      if (!row) throw notFound();
      return pickupAddressView(row);
    }
    // The owner's membership first (consuming the proof takes it), then the shop.
    await verifyAndConsumeStepUpChallenge(tx, ctx, { ...challenge, proof });
    const [seller] = await lockSellers(tx, [ctx.sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    if (!seller.isActive || seller.status !== "APPROVED") throw new DomainError("ACTION_NOT_ALLOWED", copy.notApproved);
    const location = await tx.dispatchLocation.findFirst({ where: { sellerId: ctx.sellerId, isActive: true }, orderBy: { createdAt: "asc" } });
    if (!location) throw new DomainError("ACTION_NOT_ALLOWED", copy.noLocation);
    if (location.version !== binding.expectedVersion) throw new DomainError("VERSION_CONFLICT", copy.stale);
    if (sameAddress(location, address)) throw new DomainError("ACTION_NOT_ALLOWED", copy.same);
    if (await tx.dispatchLocationChange.count({ where: { sellerId: ctx.sellerId, state: "PENDING" } })) {
      throw new DomainError("ACTION_NOT_ALLOWED", copy.waiting);
    }
    const row = await tx.dispatchLocationChange.create({
      data: {
        sellerId: ctx.sellerId, locationId: location.id, baseVersion: location.version, requestedByMembershipId: ctx.membershipId,
        label: address.label, addressText: address.addressText, lat: address.lat, lng: address.lng,
      },
    });
    const noticesQueued = await queueSecurityNotices(tx, seller, "VENDOR_PICKUP_ADDRESS_REQUESTED", `vendor-pickup-address-requested:${row.id}`);
    // Nothing about the address itself goes into the audit trail, only where to find the request.
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: ctx.sellerId, action: "PICKUP_ADDRESS_CHANGE_REQUESTED",
      after: { changeId: row.id, baseVersion: location.version, noticesQueued }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "dispatch_location_change", resourceId: row.id, responseStatus: 201 });
    return pickupAddressView(row);
  });
}

/** The seller withdraws a request that BeautyBOX has not decided. No code: it changes nothing live. */
export async function cancelPickupAddressChange(
  ctx: VendorContext,
  input: { changeId: string; expectedVersion: number },
  idempotencyKey: string,
  requestId: string | null,
): Promise<PickupAddressView> {
  if (ctx.role !== "OWNER") throw new DomainError("FORBIDDEN", copy.notApproved);
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `vendor:${ctx.sellerId}:${ctx.membershipId}:pickup-address-cancel`, key: idempotencyKey,
      requestHash: requestHash("cancelPickupAddressChange", input),
    });
    if (claim.kind === "REPLAY") {
      const done = await tx.dispatchLocationChange.findFirst({ where: { id: input.changeId, sellerId: ctx.sellerId } });
      if (!done) throw notFound();
      return pickupAddressView(done);
    }
    await lockSellers(tx, [ctx.sellerId]);
    const row = await tx.dispatchLocationChange.findFirst({ where: { id: input.changeId, sellerId: ctx.sellerId } });
    if (!row) throw notFound();
    if (row.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This request changed. Reload to see it.");
    if (row.state !== "PENDING") throw new DomainError("ACTION_NOT_ALLOWED", "BeautyBOX has already decided this request.");
    const cancelled = await tx.dispatchLocationChange.update({
      where: { id: row.id }, data: { state: "CANCELLED", decidedAt: null, version: { increment: 1 }, updatedAt: now() },
    });
    await audit(tx, {
      actor: { type: "VENDOR", id: ctx.membershipId }, entityType: "seller", entityId: ctx.sellerId, action: "PICKUP_ADDRESS_CHANGE_CANCELLED",
      after: { changeId: row.id }, requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "dispatch_location_change", resourceId: row.id, responseStatus: 200 });
    return pickupAddressView(cancelled);
  });
}
