import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { grantStaffMembership } from "@/modules/staff/members";
import { requireStaff } from "@/modules/staff/identity";
import { resetDatabase } from "./harness";
import { assertVendorIdentityAvailable, requireEligibleVendorContext } from "@/modules/vendors/identity";

beforeEach(resetDatabase);

const vendor = { authUserId: randomUUID(), email: "owner@example.test", displayName: "Vendor" };
const staff = { authUserId: randomUUID(), email: "staff@example.test", displayName: "Staff", role: "SUPPORT" as const, reason: "Test" };
const auth = { cookies: { getAll: () => [] }, headers: new Headers({ "x-test-vendor": `${vendor.authUserId}:aal1` }) };

async function createMembership() {
  await db().sellerMembership.create({ data: {
    ...vendor, seller: { create: { type: "THIRD_PARTY", name: "Shop", status: "APPROVED", isActive: true } },
  } });
}

const overlaps = [{ email: "Owner@example.test" }, { authUserId: vendor.authUserId }];

it.each(overlaps)("rejects onboarding if staff already own %j", async (overlap) => {
  await grantStaffMembership({ ...staff, ...overlap });
  await expect(transaction((tx) => assertVendorIdentityAvailable(tx, vendor))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
});

it.each(overlaps)("blocks staff grants and access for a shared %j", async (overlap) => {
  await createMembership();
  await expect(requireEligibleVendorContext(auth)).resolves.toMatchObject({ authUserId: vendor.authUserId });
  await expect(grantStaffMembership({ ...staff, ...overlap })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  expect(await db().staffMember.count()).toBe(0);

  // Simulate conflicting legacy rows. Neither authenticated persona should have access.
  const conflict = await db().staffMember.create({ data: {
    authUserId: staff.authUserId, email: staff.email, displayName: staff.displayName, role: staff.role, ...overlap,
  } });
  await expect(requireEligibleVendorContext(auth)).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(requireStaff({ ...auth, headers: new Headers({ "x-test-staff": `${conflict.authUserId}:aal2` }) })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(grantStaffMembership({ ...staff, authUserId: conflict.authUserId })).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
});

it("serializes concurrent staff grants and vendor onboarding for one email", async () => {
  const grants = await Promise.allSettled([
    grantStaffMembership({ ...staff, email: vendor.email }),
    transaction(async (tx) => {
      await assertVendorIdentityAvailable(tx, vendor);
      await tx.sellerMembership.create({ data: {
        ...vendor, seller: { create: { type: "THIRD_PARTY", name: "Shop", status: "DRAFT", isActive: false } },
      } });
    }),
  ]);
  expect(grants.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(grants.find((result) => result.status === "rejected")?.reason).toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  expect(await db().staffMember.count() + await db().sellerMembership.count()).toBe(1);
});
