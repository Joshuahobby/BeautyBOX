import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { advanceSeconds, drainJobs, key, resetDatabase, seedShop } from "./harness";
import { issuePayoutDestinationStepUp, updateVendorPayoutDestination } from "@/modules/payouts/destination";
import { requireEligibleVendorContext } from "@/modules/vendors/identity";
import { db } from "@/server/db";
import { approvedVendor, vendorCode } from "./vendor-helpers";

// A payout-account change tells the shop. The spec (section 4.3, point 4) says the previously
// verified contact is told at once; the notice carries no account number, name or amount.

const EVENT = "VENDOR_PAYOUT_DESTINATION_CHANGED";
const bank = () => ({
  method: "BANK_TRANSFER" as const,
  destination: randomUUID().replaceAll("-", "").replace(/\d/g, (digit) => String.fromCharCode(71 + Number(digit))),
  accountHolderName: "Synthetic shop",
});

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
});

async function shop(contactEmail: string | null) {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { contactEmail } });
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: vendor.sellerId } });
  const ctx = await requireEligibleVendorContext({ cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": vendor.session }) });
  const seller = () => db().seller.findUniqueOrThrow({ where: { id: vendor.sellerId } });
  const change = async (payout: ReturnType<typeof bank>, token = key()) => {
    advanceSeconds(61); // a new code can be asked for after a minute
    const edit = { expectedVersion: (await seller()).version, payout };
    const { challengeId } = await issuePayoutDestinationStepUp(ctx, edit);
    const authorized = { ...edit, challengeId, otp: (await vendorCode(challengeId)).code };
    await updateVendorPayoutDestination(ctx, authorized, token, null);
    return { authorized, token };
  };
  const notices = () => db().vendorNotification.findMany({ where: { eventType: EVENT }, orderBy: { recipientEmail: "asc" } });
  return { vendor, member, ctx, seller, change, notices };
}

it("tells the owner and the shop's contact address once when the payout account changes", async () => {
  const { vendor, member, change, notices, seller } = await shop("contact@example.test");
  const first = bank();
  await change(first);
  const version = (await seller()).payoutDestinationVersion;

  const queued = await notices();
  expect(queued.map((n) => n.recipientEmail).sort()).toEqual([member.email, "contact@example.test"].sort());
  for (const notice of queued) {
    expect(notice).toMatchObject({ sellerId: vendor.sellerId, eventType: EVENT, state: "QUEUED" });
    expect(notice.dedupeKey).toContain(`${vendor.sellerId}:${version}`);
    // Nothing about the account goes into the queued row.
    expect(JSON.stringify(notice)).not.toContain(first.destination);
  }

});

it("sends one notice when the contact address is the owner's own, and none for a replay", async () => {
  const { member, change, notices, ctx, seller } = await shop(null);
  const { authorized, token } = await change(bank());
  expect((await notices()).map((n) => n.recipientEmail)).toEqual([member.email]);
  const version = (await seller()).payoutDestinationVersion;
  await updateVendorPayoutDestination(ctx, authorized, token, null);
  expect(await notices()).toHaveLength(1);
  expect((await seller()).payoutDestinationVersion).toBe(version);
});

it("sends nothing when the account is saved unchanged", async () => {
  const { change, notices, seller } = await shop("contact@example.test");
  const payout = bank();
  await change(payout);
  const before = await notices();
  const version = (await seller()).payoutDestinationVersion;
  await change(payout);
  expect((await seller()).payoutDestinationVersion).toBe(version);
  expect(await notices()).toHaveLength(before.length);
});

it("sends a notice for each later change, and the e-mail says nothing about the account", async () => {
  const { change, notices } = await shop("contact@example.test");
  await change(bank());
  await change(bank());
  expect(await notices()).toHaveLength(4);
  await drainJobs();
  const sent = await db().vendorNotification.findMany({ where: { eventType: EVENT, state: "SENT" } });
  expect(sent).toHaveLength(4);
  for (const notice of sent) expect(notice.payload).toEqual({});
});

it("keeps the audit free of the account and records how many notices went out", async () => {
  const { vendor, change } = await shop("contact@example.test");
  const payout = bank();
  await change(payout);
  const events = await db().auditEvent.findMany({ where: { entityId: vendor.sellerId, action: "PAYOUT_DESTINATION_CHANGED" } });
  expect(events).toHaveLength(1);
  expect(events[0]!.afterSummary).toMatchObject({ noticesQueued: 2 });
  expect(JSON.stringify(events)).not.toContain(payout.destination);
});
