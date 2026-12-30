import "server-only";
import { z } from "zod";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import { lockSellers, setCommandTimeouts } from "@/modules/shared/locks";
import { assertSafeStaffReason } from "@/modules/shared/sensitive-text";
import { queueSecurityNotices } from "@/modules/vendors/notice-recipients";
import { pickupAddressView, type PickupAddressView } from "@/modules/vendors/pickup-address";
import { db, transaction } from "@/server/db";
import type { StaffPickupAddressDecisionInput } from "@/server/http/staff-schemas";
import { can } from "./capabilities";
import type { StaffIdentity } from "./identity";

// BeautyBOX Operations decides a shop's request to move its pickup address (DR-213). Approving updates the shop's
// one dispatch location in place and bumps its version, so every delivery quote made from the old pin stops
// working at payment. Orders already paid keep the origin they were quoted from.

export type StaffPickupAddress = {
  current: { label: string; addressText: string; lat: number; lng: number; version: number } | null;
  pending: (PickupAddressView & { baseVersion: number; stale: boolean }) | null;
  lastDecision: PickupAddressView | null;
  /** Paid orders of this shop that nobody has collected yet: the goods may be at the old address. */
  openOrders: number;
};

/** A paid order the shop has not handed over: it still has to be collected from somewhere. */
const UNCOLLECTED = ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP", "ON_HOLD"] as const;

const notAllowed = (message: string) => new DomainError("ACTION_NOT_ALLOWED", message);

export async function getStaffPickupAddress(staff: StaffIdentity, sellerId: string): Promise<StaffPickupAddress> {
  if (!can(staff.role, "vendors.read")) throw new DomainError("FORBIDDEN", "Your role cannot see vendors.");
  if (!z.uuid().safeParse(sellerId).success) throw notFound();
  const seller = await db().seller.findFirst({ where: { id: sellerId, type: "THIRD_PARTY" }, select: { id: true } });
  if (!seller) throw notFound();
  const [location, pending, lastDecision, openOrders] = await Promise.all([
    db().dispatchLocation.findFirst({ where: { sellerId, isActive: true }, orderBy: { createdAt: "asc" } }),
    db().dispatchLocationChange.findFirst({ where: { sellerId, state: "PENDING" } }),
    db().dispatchLocationChange.findFirst({
      where: { sellerId, state: { in: ["APPROVED", "REJECTED"] } }, orderBy: [{ decidedAt: "desc" }, { id: "desc" }],
    }),
    db().vendorOrder.count({ where: { sellerId, state: { in: [...UNCOLLECTED] } } }),
  ]);
  return {
    current: location
      ? { label: location.label, addressText: location.addressText, lat: Number(location.lat), lng: Number(location.lng), version: location.version }
      : null,
    pending: pending
      ? { ...pickupAddressView(pending), baseVersion: pending.baseVersion, stale: !location || location.version !== pending.baseVersion }
      : null,
    lastDecision: lastDecision ? pickupAddressView(lastDecision) : null,
    openOrders,
  };
}

export async function decidePickupAddressChange(
  staff: StaffIdentity,
  sellerId: string,
  changeId: string,
  input: StaffPickupAddressDecisionInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffPickupAddress> {
  if (!can(staff.role, "vendors.approve")) throw new DomainError("FORBIDDEN", "Your role cannot decide vendor requests.");
  if (!z.uuid().safeParse(sellerId).success || !z.uuid().safeParse(changeId).success) throw notFound();
  const reason = input.reason.trim();
  if (!reason) throw new DomainError("VALIDATION_ERROR", "Give a reason for the decision.", { fieldErrors: [{ field: "reason", message: "Required." }] });
  assertSafeStaffReason(reason);
  await transaction(async (tx) => {
    await setCommandTimeouts(tx);
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:pickup-address:${changeId}`, key: idempotencyKey,
      requestHash: requestHash("decidePickupAddressChange", { sellerId, changeId, ...input }),
    });
    if (claim.kind === "REPLAY") return;
    const [seller] = await lockSellers(tx, [sellerId]);
    if (seller?.type !== "THIRD_PARTY") throw notFound();
    const change = await tx.dispatchLocationChange.findFirst({ where: { id: changeId, sellerId } });
    if (!change) throw notFound();
    if (change.version !== input.expectedVersion) throw new DomainError("VERSION_CONFLICT", "This request changed. Reload to see it.");
    if (change.state !== "PENDING") throw notAllowed("This request has already been decided or withdrawn.");
    const at = now();
    let locationVersion: number | null = null;
    if (input.decision === "APPROVE") {
      if (seller.status !== "APPROVED" || !seller.isActive) throw notAllowed("The shop must be approved and active to move its pickup address.");
      const location = await tx.dispatchLocation.findFirst({ where: { id: change.locationId, sellerId, isActive: true } });
      if (!location) throw notAllowed("The shop has no active pickup address to move.");
      // Asked against another version of the location: the pin it was measured against is gone.
      if (location.version !== change.baseVersion) {
        throw new DomainError("VERSION_CONFLICT", "The pickup address changed after this request. Send it back and ask the shop to ask again.");
      }
      const moved = await tx.dispatchLocation.update({
        where: { id: location.id },
        data: {
          label: change.label, addressText: change.addressText, lat: change.lat, lng: change.lng,
          // Operations looked at it: it is reviewed business data, as an approved application's is.
          approvalState: "APPROVED", dataOrigin: "VERIFIED", version: { increment: 1 },
        },
      });
      locationVersion = moved.version;
    }
    await tx.dispatchLocationChange.update({
      where: { id: change.id },
      data: {
        state: input.decision === "APPROVE" ? "APPROVED" : "REJECTED", decidedByStaffId: staff.staffId, decidedAt: at,
        decisionNote: reason, version: { increment: 1 }, updatedAt: at,
      },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId }, entityType: "seller", entityId: sellerId,
      action: input.decision === "APPROVE" ? "PICKUP_ADDRESS_CHANGE_APPROVED" : "PICKUP_ADDRESS_CHANGE_REJECTED",
      before: { locationVersion: change.baseVersion },
      after: { changeId: change.id, locationVersion: locationVersion ?? change.baseVersion },
      reason, requestId,
    });
    await queueSecurityNotices(
      tx, seller, input.decision === "APPROVE" ? "VENDOR_PICKUP_ADDRESS_APPROVED" : "VENDOR_PICKUP_ADDRESS_REJECTED",
      `vendor-pickup-address-${input.decision === "APPROVE" ? "approved" : "rejected"}:${change.id}`,
    );
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "dispatch_location_change", resourceId: change.id, responseStatus: 200 });
  });
  return getStaffPickupAddress(staff, sellerId);
}
