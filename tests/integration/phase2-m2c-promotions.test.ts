import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { POST as offer } from "@/app/api/v1/vendor/promotions/offers/route";
import { POST as bundle } from "@/app/api/v1/vendor/promotions/bundles/route";
import { POST as endOffer } from "@/app/api/v1/vendor/promotions/offers/[offerId]/end/route";
import { POST as endBundle } from "@/app/api/v1/vendor/promotions/bundles/[bundleId]/end/route";
import { POST as issue } from "@/app/api/v1/vendor/step-up/route";
import { createOffers } from "@/modules/catalog/offers";
import { createBundle } from "@/modules/catalog/bundles";
import { now } from "@/modules/shared/clock";
import { db } from "@/server/db";
import { resetDatabase, seedShop } from "./harness";
import { approvedVendor, params, vendorRequest, vendorStockProduct, vendorCode } from "./vendor-helpers";

afterEach(() => setAdaptersForTests({}));
let seller: Awaited<ReturnType<typeof approvedVendor>>;
let productId: string;
let second: string;
beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  setAdaptersForTests({ email: new FakeEmailAdapter({ persist: false }) });
  seller = await approvedVendor();
  productId = (await vendorStockProduct(seller)).productId;
  second = (await vendorStockProduct(seller)).productId;
});

const dates = () => ({ startsAt: now().toISOString(), endsAt: new Date(+now() + 86400000).toISOString() });
const sale = (percentOff: number) => ({ productId, percentOff, ...dates() });
const pair = () => ({ name: "Test pair", productIds: [productId, second], percentOff: 20, ...dates() });
const post = (route: typeof offer, path: string, body: unknown, key: string = randomUUID()) =>
  route(vendorRequest(seller.session, "POST", "/api/v1/vendor/" + path, body, key), params({}));
const create = (body: unknown, key?: string) => post(offer, "promotions/offers", body, key);
const combine = (body: unknown) => post(bundle, "promotions/bundles", body);

it("21% without previewConfirmed is 422 PREVIEW_REQUIRED", async () => {
  const response = await create(sale(21));
  expect(response.status).toBe(422);
  expect(await response.json()).toMatchObject({ code: "PREVIEW_REQUIRED" });
  expect((await combine({ ...pair(), percentOff: 21 })).status).toBe(422);
});

it("50% needs a step-up code", async () => {
  expect((await create({ ...sale(50), previewConfirmed: true })).status).toBe(422);
  expect((await combine({ ...pair(), percentOff: 50, previewConfirmed: true })).status).toBe(422);
});

it("a code issued for 50% does not authorise 60%, different dates or another product", async () => {
  const payload = { ...sale(50), previewConfirmed: true };
  const response = await post(issue, "step-up", { action: "VENDOR_STEEP_DISCOUNT", payload });
  expect(response.status).toBe(200);
  const stepUp = await vendorCode((await response.json()).challengeId);
  for (const change of [{ percentOff: 60 }, { productId: second }, { endsAt: new Date(+now() + 172800000).toISOString() }]) {
    expect((await create({ ...payload, ...change, stepUp })).status).toBe(401);
  }
  const key = randomUUID();
  const created = await create({ ...payload, stepUp }, key);
  expect(created.status).toBe(201);
  expect(await (await create({ ...payload, stepUp }, key)).json()).toEqual(await created.json());
  expect((await create({ ...payload, stepUp })).status).toBe(401);
});

it("a bundle of another seller's product is 404", async () => {
  const other = await vendorStockProduct(await approvedVendor());
  expect((await combine({ ...pair(), productIds: [productId, other.productId] })).status).toBe(404);
  expect((await create({ ...sale(20), productId: other.productId })).status).toBe(404);
});

it("checks the exact set and consumes the bundle code only on success", async () => {
  const payload = { ...pair(), percentOff: 50, previewConfirmed: true };
  const response = await post(issue, "step-up", { action: "VENDOR_STEEP_DISCOUNT", payload });
  expect(response.status).toBe(200);
  const stepUp = await vendorCode((await response.json()).challengeId);
  const third = await vendorStockProduct(seller);
  expect((await combine({ ...payload, stepUp, productIds: [productId, third.productId] })).status).toBe(401);
  expect((await combine({ ...payload, stepUp })).status).toBe(201);
});

it("rejects extra fields, duplicate products, invalid percentages, windows and overlapping offers", async () => {
  for (const extra of [{ sellerId: seller.sellerId }, { percentOff: 91 }, { percentOff: 0 },
    { endsAt: now().toISOString() }, { stepUp: { challengeId: randomUUID(), code: "000000", proof: true } }]) {
    expect((await create({ ...sale(20), ...extra })).status).toBe(422);
  }
  expect((await combine({ ...pair(), productIds: [productId, productId] })).status).toBe(422);
  expect((await create(sale(20))).status).toBe(201);
  expect((await create(sale(20))).status).toBe(422);
});

it("attributes creation and ending to the member, excludes other shops and replays once", async () => {
  const other = await approvedVendor();
  const offerId = (await (await create(sale(20))).json()).id;
  const bundleId = (await (await combine({ ...pair(), endsAt: undefined })).json()).id;
  const attribution = { createdByMembershipId: seller.membershipId, dataOrigin: "VERIFIED" };
  expect(await db().offer.findUniqueOrThrow({ where: { id: offerId } })).toMatchObject(attribution);
  expect(await db().bundle.findUniqueOrThrow({ where: { id: bundleId } })).toMatchObject({
    ...attribution, sellerId: seller.sellerId, endsAt: null,
  });
  for (const id of [offerId, bundleId]) {
    const key = randomUUID();
    const end = (session: string) => id === offerId
      ? endOffer(vendorRequest(session, "POST", `/api/v1/vendor/promotions/offers/${id}/end`, {}, key), params({ offerId }))
      : endBundle(vendorRequest(session, "POST", `/api/v1/vendor/promotions/bundles/${id}/end`, {}, key), params({ bundleId }));
    expect((await end(other.session)).status).toBe(404);
    expect((await end(seller.session)).status).toBe(200);
    expect((await end(seller.session)).status).toBe(200);
    expect(await db().auditEvent.count({ where: { entityId: id, actorType: "VENDOR", actorId: seller.membershipId } })).toBe(2);
  }
});

it("a bundle of an unapproved product is refused", async () => {
  await db().product.update({ where: { id: second }, data: { publishState: "DRAFT", moderationState: "PENDING_REVIEW" } });
  expect((await combine(pair())).status).toBe(422);
});

it("staff cannot put a third-party product in a staff bundle or offer", async () => {
  const staff = { staffId: randomUUID(), authUserId: randomUUID(), displayName: "Test", role: "ADMIN" as const,
    email: "staff@example.test", roleVersion: 1 };
  await expect(createBundle(staff, pair(), randomUUID(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  await expect(createOffers(staff, { ...pair(), campaign: "Test" }, randomUUID(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  // One BeautyBOX product with one seller product: refused in the module, before the database's own check.
  const official = await db().product.findFirstOrThrow({ where: { seller: { type: "FIRST_PARTY" }, publishState: "PUBLISHED" } });
  await expect(createBundle(staff, { ...pair(), productIds: [official.id, productId] }, randomUUID(), null))
    .rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect(await db().bundle.count({ where: { name: "Test pair" } })).toBe(0);
  expect(await db().offer.count({ where: { productId: { in: [productId, second] } } })).toBe(0);
});

it("only an approved shop can ask for a steep discount code", async () => {
  const payload = { ...sale(50), previewConfirmed: true };
  await db().seller.update({ where: { id: seller.sellerId }, data: { status: "DRAFT" } });
  expect((await post(issue, "step-up", { action: "VENDOR_STEEP_DISCOUNT", payload })).status).toBe(403);
  await db().seller.update({ where: { id: seller.sellerId }, data: { status: "APPROVED" } });
  expect((await post(issue, "step-up", { action: "VENDOR_STEEP_DISCOUNT", payload: { ...payload, percentOff: 49 } })).status).toBe(422);
  expect(await db().stepUpChallenge.count({ where: { sellerId: seller.sellerId } })).toBe(0);
});
