import { beforeEach, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { decidePickupAddressChange, getStaffPickupAddress } from "@/modules/staff/pickup-address";
import { requireEligibleVendorContext, type VendorContext } from "@/modules/vendors/identity";
import {
  cancelPickupAddressChange, getVendorPickupAddress, issuePickupAddressStepUp, requestPickupAddressChange,
} from "@/modules/vendors/pickup-address";
import { db } from "@/server/db";
import type { PickupAddress } from "@/server/http/vendor-schemas";
import { advanceSeconds, drainJobs, key, resetDatabase, seedShop } from "./harness";
import { approvedVendor, staffIdentity, vendorCode } from "./vendor-helpers";

// DR-213: a seller asks to move the shop's pickup address with an e-mailed code, and BeautyBOX Operations decides.
// Until it decides, the current address stays in use. Approving updates the shop's one location in place.

const NEW_ADDRESS: PickupAddress = { label: "Kimironko stall", addressText: "Kimironko market, row C, stall 12", lat: -1.9488, lng: 30.1256 };
const FAR_AWAY: PickupAddress = { label: "Huye stall", addressText: "Huye town centre, near the post office", lat: -2.5967, lng: 29.7394 };
const CONTACT = "contact@example.test";

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

async function shop() {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail: CONTACT } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const ctx: VendorContext = await requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": vendor.session }) });
  const location = () => db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const asked = async (address: PickupAddress, over: { version?: number } = {}) => {
    advanceSeconds(61); // a new code can be asked for after a minute
    const edit = { expectedVersion: over.version ?? (await location()).version, address };
    const { challengeId } = await issuePickupAddressStepUp(ctx, edit);
    return { ...edit, stepUp: { challengeId, code: (await vendorCode(challengeId)).code } };
  };
  const request = async (address: PickupAddress = NEW_ADDRESS) => requestPickupAddressChange(ctx, await asked(address), key(), null);
  const noticeRows = (eventType: string) => db().vendorNotification.findMany({ where: { sellerId: vendor.sellerId, eventType } });
  return { vendor, member, ctx, location, asked, request, noticeRows };
}

it("keeps the current address while a request waits, and tells the owner and the contact address", async () => {
  const { vendor, member, location, request, noticeRows, ctx } = await shop();
  const before = await location();
  const view = await request();
  expect(view).toMatchObject({ state: "PENDING", label: NEW_ADDRESS.label, addressText: NEW_ADDRESS.addressText, lat: NEW_ADDRESS.lat, lng: NEW_ADDRESS.lng });

  const after = await location();
  expect(after).toMatchObject({ label: before.label, addressText: before.addressText, version: before.version });
  const state = await getVendorPickupAddress(ctx);
  expect(state.pending?.id).toBe(view.id);
  expect(state.current).toMatchObject({ addressText: before.addressText, version: before.version });

  expect((await noticeRows("VENDOR_PICKUP_ADDRESS_REQUESTED")).map((n) => n.recipientEmail).sort()).toEqual([member.email, CONTACT].sort());
  const events = await db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action: "PICKUP_ADDRESS_CHANGE_REQUESTED" } });
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(NEW_ADDRESS.addressText);
  expect(events[0]!.afterSummary).toMatchObject({ changeId: view.id, baseVersion: before.version, noticesQueued: 2 });
  // The e-mail names nothing about the address.
  await drainJobs();
  const sent = await db().vendorNotification.findMany({ where: { eventType: "VENDOR_PICKUP_ADDRESS_REQUESTED", state: "SENT" } });
  expect(sent).toHaveLength(2);
  for (const notice of sent) expect(JSON.stringify(notice)).not.toContain(NEW_ADDRESS.addressText);
});

it("binds the code to the exact address, and a replay neither spends the code twice nor adds a notice", async () => {
  const { ctx, asked, noticeRows } = await shop();
  const authorised = await asked(NEW_ADDRESS);
  await expect(requestPickupAddressChange(ctx, { ...authorised, address: { ...NEW_ADDRESS, lat: -1.95 } }, key(), null))
    .rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(requestPickupAddressChange(ctx, { ...authorised, stepUp: { ...authorised.stepUp, code: "000000" } }, key(), null))
    .rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const token = key();
  const first = await requestPickupAddressChange(ctx, authorised, token, null);
  const again = await requestPickupAddressChange(ctx, authorised, token, null);
  expect(again.id).toBe(first.id);
  expect(await noticeRows("VENDOR_PICKUP_ADDRESS_REQUESTED")).toHaveLength(2);
  expect(await db().dispatchLocationChange.count()).toBe(1);
  // The spent code opens nothing else.
  await expect(requestPickupAddressChange(ctx, authorised, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
});

it("refuses what could never be sent: the same address, a pin outside the delivery area and a second request", async () => {
  const { ctx, location, request } = await shop();
  const now = await location();
  const same: PickupAddress = { label: now.label, addressText: now.addressText, lat: Number(now.lat), lng: Number(now.lng) };
  await expect(issuePickupAddressStepUp(ctx, { expectedVersion: now.version, address: same })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  await expect(issuePickupAddressStepUp(ctx, { expectedVersion: now.version, address: FAR_AWAY })).rejects.toMatchObject({ code: "OUTSIDE_COVERAGE" });
  await expect(issuePickupAddressStepUp(ctx, { expectedVersion: now.version + 5, address: NEW_ADDRESS })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  await expect(issuePickupAddressStepUp(ctx, { expectedVersion: now.version, address: { ...NEW_ADDRESS, addressText: "x" } })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(await db().stepUpChallenge.count()).toBe(0);
  await request();
  await expect(issuePickupAddressStepUp(ctx, { expectedVersion: now.version, address: { ...NEW_ADDRESS, label: "Another" } }))
    .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
});

it("lets only the owner of an approved shop ask", async () => {
  const { vendor, ctx } = await shop();
  const edit = { expectedVersion: (await db().dispatchLocation.findFirstOrThrow({ where: { sellerId: vendor.sellerId } })).version, address: NEW_ADDRESS };
  await expect(issuePickupAddressStepUp({ ...ctx, sellerStatus: "SUSPENDED" }, edit)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(issuePickupAddressStepUp({ ...ctx, role: "MEMBER" as never }, edit)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("lets the owner withdraw a waiting request, and a withdrawn one cannot be decided", async () => {
  const { ctx, request, location } = await shop();
  const view = await request();
  const staff = await staffIdentity("OPERATIONS");
  const cancelled = await cancelPickupAddressChange(ctx, { changeId: view.id, expectedVersion: view.version }, key(), null);
  expect(cancelled.state).toBe("CANCELLED");
  expect((await getVendorPickupAddress(ctx)).pending).toBeNull();
  await expect(cancelPickupAddressChange(ctx, { changeId: view.id, expectedVersion: cancelled.version }, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  await expect(decidePickupAddressChange(staff, ctx.sellerId, view.id, { decision: "APPROVE", expectedVersion: cancelled.version, reason: "Checked" }, key(), null))
    .rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  // Withdrawing frees the shop to ask again.
  const next = await request({ ...NEW_ADDRESS, label: "Second try" });
  expect(next.state).toBe("PENDING");
  expect((await location()).version).toBe(1);
});

it("moves the shop's location in place when Operations approves, retiring the old version", async () => {
  const { vendor, ctx, request, location, noticeRows } = await shop();
  const before = await location();
  const lot = await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } });
  const view = await request();
  const staff = await staffIdentity("OPERATIONS");
  const seen = await getStaffPickupAddress(staff, vendor.sellerId);
  expect(seen).toMatchObject({ pending: { id: view.id, stale: false, baseVersion: before.version }, openOrders: 0 });

  const result = await decidePickupAddressChange(staff, vendor.sellerId, view.id, { decision: "APPROVE", expectedVersion: view.version, reason: "Checked on the map and by phone" }, key(), null);
  expect(result.pending).toBeNull();
  expect(result.lastDecision).toMatchObject({ state: "APPROVED", decisionNote: "Checked on the map and by phone" });

  const after = await location();
  expect(after).toMatchObject({ id: before.id, label: NEW_ADDRESS.label, addressText: NEW_ADDRESS.addressText, version: before.version + 1, isActive: true, approvalState: "APPROVED", dataOrigin: "VERIFIED" });
  expect(Number(after.lat)).toBeCloseTo(NEW_ADDRESS.lat, 6);
  expect(Number(after.lng)).toBeCloseTo(NEW_ADDRESS.lng, 6);
  // Same row, so stock and quotes tied to it stay tied; nothing new was created.
  expect(await db().dispatchLocation.count({ where: { sellerId: vendor.sellerId } })).toBe(lot);
  expect((await getVendorPickupAddress(ctx)).current).toMatchObject({ addressText: NEW_ADDRESS.addressText, version: before.version + 1 });
  expect((await noticeRows("VENDOR_PICKUP_ADDRESS_APPROVED")).map((n) => n.recipientEmail)).toHaveLength(2);
  const events = await db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action: "PICKUP_ADDRESS_CHANGE_APPROVED" } });
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({ actorType: "STAFF", reason: "Checked on the map and by phone" });
  expect(JSON.stringify(events)).not.toContain(NEW_ADDRESS.addressText);
});

it("sends a refused request back with its reason and keeps the old address", async () => {
  const { vendor, ctx, request, location, noticeRows } = await shop();
  const before = await location();
  const view = await request();
  const staff = await staffIdentity("ADMIN");
  await expect(decidePickupAddressChange(staff, vendor.sellerId, view.id, { decision: "REJECT", expectedVersion: view.version, reason: " " }, key(), null))
    .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await decidePickupAddressChange(staff, vendor.sellerId, view.id, { decision: "REJECT", expectedVersion: view.version, reason: "The pin is in the middle of the road" }, key(), null);
  expect(await location()).toMatchObject({ addressText: before.addressText, version: before.version });
  const state = await getVendorPickupAddress(ctx);
  expect(state.pending).toBeNull();
  expect(state.lastDecision).toMatchObject({ state: "REJECTED", decisionNote: "The pin is in the middle of the road" });
  expect(await noticeRows("VENDOR_PICKUP_ADDRESS_REJECTED")).toHaveLength(2);
  // The reason is for the seller app, never the e-mail.
  await drainJobs();
  for (const notice of await db().vendorNotification.findMany({ where: { eventType: "VENDOR_PICKUP_ADDRESS_REJECTED" } })) {
    expect(JSON.stringify(notice)).not.toContain("middle of the road");
  }
});

it("refuses a decision that is stale, from the wrong role, or on a shop that is no longer approved", async () => {
  const { vendor, request, location } = await shop();
  const first = await location();
  const view = await request();
  const decide = (staff: Awaited<ReturnType<typeof staffIdentity>>, over: Partial<{ expectedVersion: number }> = {}) =>
    decidePickupAddressChange(staff, vendor.sellerId, view.id, { decision: "APPROVE", expectedVersion: over.expectedVersion ?? view.version, reason: "Checked" }, key(), null);
  await expect(decide(await staffIdentity("SUPPORT"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(decide(await staffIdentity("FINANCE"))).rejects.toMatchObject({ code: "FORBIDDEN" });
  const operations = await staffIdentity("OPERATIONS");
  await expect(decide(operations, { expectedVersion: view.version + 3 })).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

  // Another change moved the location after the request was made: the pin it was checked against is gone.
  await db().dispatchLocation.update({ where: { id: (await location()).id }, data: { version: { increment: 1 } } });
  await expect(decide(operations)).rejects.toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await getStaffPickupAddress(operations, vendor.sellerId)).pending?.stale).toBe(true);

  await db().dispatchLocation.update({ where: { id: (await location()).id }, data: { version: first.version } });
  await db().seller.update({ where: { id: vendor.sellerId }, data: { status: "SUSPENDED" } });
  await expect(decide(operations)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  expect(await db().dispatchLocationChange.count({ where: { state: "PENDING" } })).toBe(1);
});

it("shows Operations how many paid orders still wait for collection", async () => {
  const { vendor } = await shop();
  const staff = await staffIdentity("SUPPORT");
  expect((await getStaffPickupAddress(staff, vendor.sellerId)).openOrders).toBe(0);
  await expect(getStaffPickupAddress(staff, "not-a-uuid")).rejects.toMatchObject({ code: "NOT_FOUND" });
});
