import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { POST } from "@/app/api/v1/vendor/products/[productId]/stock/route";
import { GET } from "@/app/api/v1/vendor/products/[productId]/route";
import { db } from "@/server/db";
import { resetDatabase, seedShop } from "./harness";
import { approvedVendor, params, vendorRequest, vendorStockProduct } from "./vendor-helpers";

let seller: Awaited<ReturnType<typeof approvedVendor>>;
let item: Awaited<ReturnType<typeof vendorStockProduct>>;
beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  seller = await approvedVendor();
  item = await vendorStockProduct(seller);
});

function change(delta: number, expectedVersion = 1, extra = {}, key: string = randomUUID(), productId = item.productId) {
  return POST(vendorRequest(seller.session, "POST", `/api/v1/vendor/products/${productId}/stock`,
    { variantId: item.variantId, expectedVersion, delta, ...extra }, key), params({ productId }));
}

const lots = () => db().inventoryLot.findMany({ where: { variantId: item.variantId }, include: { movements: true } });

it("adds stock with one RECEIPT movement attributed to the member", async () => {
  const key = randomUUID();
  const first = await change(5, 1, {}, key);
  expect(first.status).toBe(200);
  const receipt = await first.json();
  expect(receipt).toEqual({ onHand: 5, reserved: 0, available: 5, version: 2 });
  expect(await (await change(5, 1, {}, key)).json()).toEqual(receipt);
  expect((await change(6, 1, {}, key)).status).toBe(409);
  const rows = await lots();
  expect(rows).toMatchObject([{ quantityOnHand: 5, movements: [{ type: "RECEIPT", actorType: "VENDOR",
    actorId: seller.membershipId, onHandDelta: 5, reason: "Seller stock update" }] }]);
  expect(await db().auditEvent.findMany({ where: { entityId: rows[0]!.id } })).toMatchObject([{
    actorType: "VENDOR", actorId: seller.membershipId, requestId: first.headers.get("X-Request-Id"),
    beforeSummary: { onHand: 0 }, afterSummary: { onHand: 5 },
  }]);
  expect(await db().product.findUnique({ where: { id: item.productId } })).toMatchObject({
    moderationState: "APPROVED", publishState: "PUBLISHED", version: 1,
  });
});

it("refuses to go below reserved plus committed", async () => {
  item = await vendorStockProduct(seller, 5);
  await db().inventoryLot.updateMany({ where: { variantId: item.variantId }, data: { reservedQty: 1, committedQty: 2 } });
  const refused = await change(-3, 2);
  expect(refused.status).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "STOCK_CHANGED" });
  expect(await (await change(-2, 2)).json()).toEqual({ onHand: 3, reserved: 3, available: 0, version: 3 });
  const [lot] = await lots();
  expect(lot!.movements.filter(m => m.actorType === "VENDOR")).toMatchObject([{
    type: "ADJUSTMENT", onHandDelta: -2, actorId: seller.membershipId, reason: "Seller stock update",
  }]);
  expect(await db().auditEvent.count({ where: { entityId: lot!.id } })).toBe(1);
});

it("a stale version is refused", async () => {
  const responses = await Promise.all([change(1), change(1)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await lots()).toMatchObject([{ quantityOnHand: 1, version: 2 }]);
});

it("replays the original totals after another edit and refuses an old version with a new key", async () => {
  const key = randomUUID();
  const original = await (await change(5, 1, {}, key)).json();
  expect((await change(-1, 2)).status).toBe(200);
  expect(await (await change(5, 1, {}, key)).json()).toEqual(original);
  const stale = await change(2, 2);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "VERSION_CONFLICT" });
  expect(await lots()).toMatchObject([{ quantityOnHand: 4, version: 3 }]);
});

it("checks shop eligibility and product editability before a first receipt", async () => {
  await db().product.update({ where: { id: item.productId }, data: { publishState: "ARCHIVED" } });
  expect((await change(2)).status).toBe(409);
  await db().seller.update({ where: { id: seller.sellerId }, data: { status: "SUSPENDED", isActive: false } });
  expect((await change(2)).status).toBe(403);
  expect(await lots()).toHaveLength(0);
});

it("vendor A cannot change vendor B's variant (404)", async () => {
  const other = await vendorStockProduct(await approvedVendor());
  expect((await change(1, 1, { variantId: other.variantId })).status).toBe(404);
  expect((await change(1, 1, {}, randomUUID(), other.productId)).status).toBe(404);
  expect((await change(1, 1, { variantId: other.variantId }, randomUUID(), other.productId)).status).toBe(404);
  expect((await change(1, 1, { variantId: (await vendorStockProduct(seller)).variantId })).status).toBe(404);
  expect(await db().inventoryLot.count({ where: { isVendorManaged: true } })).toBe(0);
});

it("the lot is vendor-managed, OWNED and has no supplier", async () => {
  expect((await change(2)).status).toBe(200);
  expect(await lots()).toMatchObject([{ locationId: seller.locationId, isVendorManaged: true, ownership: "OWNED", supplierId: null }]);
});

it("reads and updates the active location instead of an older inactive location", async () => {
  item = await vendorStockProduct(seller, 8);
  await db().dispatchLocation.update({ where: { id: seller.locationId }, data: { isActive: false } });
  const active = await db().dispatchLocation.create({ data: {
    sellerId: seller.sellerId, label: "Active", addressText: "Test", lat: -1.94, lng: 30.06,
    isActive: true, approvalState: "APPROVED", dataOrigin: "SYNTHETIC_DEMO", parcelRules: {},
  } });
  expect((await change(2)).status).toBe(200);
  expect(await lots()).toEqual(expect.arrayContaining([
    expect.objectContaining({ locationId: active.id, quantityOnHand: 2 }),
    expect.objectContaining({ locationId: seller.locationId, quantityOnHand: 8 }),
  ]));
  const detail = await GET(vendorRequest(seller.session, "GET", "/api/v1/vendor/products/" + item.productId), params(item));
  expect(await detail.json()).toMatchObject({ variants: [{ stock: 2, lotVersion: 2 }] });
});

it("rejects forbidden fields, invalid deltas, overflow and missing keys without changing stock", async () => {
  for (const field of ["sellerId", "moderationState", "trustedAutoPublish", "isVendorManaged", "supplierId"]) {
    expect((await change(1, 1, { [field]: true })).status).toBe(422);
  }
  for (const delta of [0, 0.5, 2147483648]) expect((await change(delta)).status).toBe(422);
  expect((await change(1, 1, {}, "")).status).toBe(400);
  expect((await change(1)).status).toBe(200);
  expect((await change(2147483647, 2)).status).toBe(422);
  expect(await lots()).toMatchObject([{ quantityOnHand: 1 }]);
});
