import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailAdapter } from "@/adapters/email/fake";
import { setAdaptersForTests } from "@/adapters/registry";
import { BandsRoutingAdapter } from "@/adapters/routing/bands";
import { HOURS_PRESETS } from "@/lib/weekly-hours";
import { getCartView, removeCartLine } from "@/modules/cart/cart";
import { createOrReuseCheckout, updateCheckout } from "@/modules/checkout/checkout";
import { bandForDistanceKm, haversineMetres } from "@/modules/delivery/bands";
import { estimateDeliveryWindow, requestQuote, setExtraStopFeeAbsorbedForTests } from "@/modules/delivery/quote";
import { createProduct } from "@/modules/dev/fixtures";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { addOpenMinutes, vendorOrderSlaKey } from "@/modules/orders/sla";
import { cancelSuspendedSliceAndDispatch } from "@/modules/orders/slice-commands";
import { planSlices } from "@/modules/orders/vendor-orders";
import { applyVerifiedSuccess, releaseReservationStillUnresolved } from "@/modules/payments/outcomes";
import { staffPaymentReadiness } from "@/modules/payments/staff-request";
import type { GuestSession } from "@/modules/session/guest-session";
import { now } from "@/modules/shared/clock";
import { db } from "@/server/db";
import {
  DEST_5KM, DEST_OUTSIDE, DEST_ROUTE_DOWN, PHONES, addToCart, advanceSeconds, drainJobs, expectDomainError, key, newCustomer,
  ownerQuery, pay, resetDatabase, seedShop, settleAndDrain, type Shop,
} from "./harness";
import { approvedVendor, staffIdentity, vendorStockProduct } from "./vendor-helpers";

// Phase 2 M3b-1, Task 6 (DR-184): one bag from several shops. The delivery quote has one leg per
// seller, each routed from that seller's own dispatch point; startPayment freezes the legs, the fee
// parts and the delivery window on the order and its slices; a verified payment opens the shops'
// slices (PAID_PENDING_ACCEPT), plans the rider's pickups and starts each shop's acceptance clock
// (Task 7: the SLA check and the seller notice, counted in the shop's opening hours). With the
// marketplace off, every Phase 1 path stays as it was.
// Synthetic data only, the fake routing and payment providers, and the real PostgreSQL test database.

let shop: Shop;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});
afterEach(() => setExtraStopFeeAbsorbedForTests(true));

type Point = { lat: number; lng: number };
type DomainFailure = { code: string; message: string; fieldErrors?: { field: string; message: string }[] };

/** Inside the demo coverage and not a fake-routing fixture: each leg gets its own distance. */
const KIMIRONKO: Point = { lat: -1.949318, lng: 30.126091 };
const NEAR_BEAUTYBOX: Point = { lat: -1.945, lng: 30.065 };

/** A new settings version copied from the latest, with these columns changed (snake_case names). */
async function settings(patch: Record<string, unknown>) {
  await ownerQuery(
    `INSERT INTO commerce.settings_versions
     SELECT (jsonb_populate_record(NULL::commerce.settings_versions, to_jsonb(s) || jsonb_build_object(
       'id', gen_random_uuid(), 'version', s.version + 1, 'created_at', now(), 'reason', 'Test settings') || $1::jsonb)).*
       FROM commerce.settings_versions s ORDER BY s.version DESC LIMIT 1`,
    [JSON.stringify(patch)],
  );
}
const openMarketplace = (patch: Record<string, unknown> = {}) => settings({ marketplace_enabled: true, ...patch });

/** A pilot shop shoppers can see, open every day 08:00 to 20:00, with one product in stock. */
async function pilotShop(point: Point = NEAR_BEAUTYBOX, opts: { hours?: unknown; stock?: number } = {}) {
  const vendor = await approvedVendor();
  await db().seller.update({ where: { id: vendor.sellerId }, data: { visibleToShoppers: true } });
  await db().dispatchLocation.update({
    where: { id: vendor.locationId },
    data: { lat: point.lat, lng: point.lng, ...(opts.hours === null ? {} : { hours: (opts.hours ?? HOURS_PRESETS.EVERY_DAY.hours) as object }) },
  });
  const product = await vendorStockProduct(vendor, opts.stock ?? 5);
  return { ...vendor, ...product };
}
type PilotShop = Awaited<ReturnType<typeof pilotShop>>;

async function bag(items: { variantId: string; quantity?: number }[]) {
  const session = await newCustomer();
  for (const item of items) await addToCart(session, item.variantId, item.quantity ?? 1);
  return session;
}

/** The checkout up to a delivery quote. `email: null` leaves the recipient's e-mail blank. */
async function ready(session: GuestSession, opts: { destination?: Point; email?: string | null } = {}) {
  const cart = await getCartView(session);
  let checkout = await createOrReuseCheckout(session, { cartId: cart.id, expectedCartVersion: cart.version }, key());
  checkout = await updateCheckout(
    session,
    checkout.id,
    {
      expectedRevision: checkout.revision,
      recipient: { name: "Test Recipient", phone: "+250788555111", ...(opts.email === null ? {} : { email: opts.email ?? "buyer@example.com" }), landmark: "Blue gate" },
      destination: opts.destination ?? DEST_5KM,
      destinationConfirmed: "CUSTOMER_CONFIRMED",
    },
    key(),
  );
  const quote = await requestQuote(session, checkout.id, { expectedRevision: checkout.revision }, key());
  return { checkout, quote, total: cart.subtotalRwf + quote.amountRwf };
}

/** Moves the test clock forward to the next time it is `hhmm` in Kigali (UTC+2, no daylight saving). */
function moveClockToKigali(hhmm: string) {
  const [hours, minutes] = hhmm.split(":").map(Number) as [number, number];
  const current = now();
  const target = new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth(), current.getUTCDate(), hours - 2, minutes, 0, 0));
  if (target <= current) target.setUTCDate(target.getUTCDate() + 1);
  advanceSeconds(Math.ceil((target.getTime() - current.getTime()) / 1000));
}

const verified = (amountRwf: number) => ({
  amountRwf, currency: "RWF", providerTransactionId: `synthetic-${randomUUID()}`, providerStatus: "COMPLETED", evidenceRef: "synthetic",
});

const orderOf = (attemptId: string) =>
  db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId }, include: { order: true } }).then((attempt) => attempt.order);
const slicesOf = (orderId: string) => db().vendorOrder.findMany({ where: { orderId }, orderBy: { sliceIndex: "asc" } });
const slaJobs = () => db().outboxJob.findMany({ where: { type: "VENDOR_ORDER_SLA_CHECK" } });
const paidNotices = () => db().vendorNotification.findMany({ where: { eventType: "VENDOR_ORDER_PAID" } });
const legsOf = (quoteId: string) => db().deliveryQuoteLeg.findMany({ where: { quoteId }, orderBy: { sellerId: "asc" } });
const pointOf = (location: { lat: unknown; lng: unknown }): Point => ({ lat: Number(location.lat), lng: Number(location.lng) });
const EVERY_DAY = HOURS_PRESETS.EVERY_DAY.hours; // 08:00 to 20:00
const MINUTE = 60_000;

/** Operations sets the delivery fee of an unpaid order (Staff -> Orders). */
async function overrideDeliveryFee(orderId: string, deliveryRwf: number) {
  const ops = await staffIdentity("OPERATIONS");
  const { version } = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { action: "OVERRIDE_DELIVERY_FEE", expectedVersion: version, reason: "Fee agreed with the customer", deliveryRwf }, key(), null);
}

/** What a shop's opened slice leaves behind: nothing of it may exist for an order that was not paid as agreed. */
const shopTraces = async () => ({
  fulfillments: await db().fulfillment.count(),
  stops: await db().fulfillmentStop.count(),
  slaChecks: (await slaJobs()).length,
  notices: (await paidNotices()).length,
  noticeSends: await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } }),
});
const NO_TRACES = { fulfillments: 0, stops: 0, slaChecks: 0, notices: 0, noticeSends: 0 };

describe("marketplace off: Phase 1 stays as it was", () => {
  it("planSlices refuses another seller's line unless the caller allows several sellers", () => {
    const lines = [{ sellerId: "shop", lineTotalRwf: 15_000n }, { sellerId: "vendor-b", lineTotalRwf: 1_000n }, { sellerId: "vendor-a", lineTotalRwf: 2_000n }];
    expect(() => planSlices(lines, "shop")).toThrow(/can't be bought here yet/);
    expect(() => planSlices(lines, "shop", { allowMultiSeller: false })).toThrow(/can't be bought here yet/);
    expect(planSlices(lines, "shop", { allowMultiSeller: true })).toEqual([
      { sellerId: "shop", sliceIndex: 1, subtotalRwf: 15_000n, lineCount: 1 },
      { sellerId: "vendor-a", sliceIndex: 2, subtotalRwf: 2_000n, lineCount: 1 },
      { sellerId: "vendor-b", sliceIndex: 3, subtotalRwf: 1_000n, lineCount: 1 },
    ]);
  });

  it("refuses a shop's item at the quote and at payment once the marketplace is off", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const quoted = await ready(session);

    await settings({ marketplace_enabled: false });
    // A quote taken while the marketplace was open cannot be paid after it closed.
    await expectDomainError(pay(session, quoted), "QUOTE_INVALID");
    // And no new quote is given: the shop's item is no longer sellable.
    await expectDomainError(requestQuote(session, quoted.checkout.id, { expectedRevision: quoted.checkout.revision }, key()), "STOCK_CHANGED");
    expect(await db().order.count()).toBe(0);
  });

  it("keeps a bulky item out of the basket, and writes no legs, fee parts, stops or shop jobs for a paid order", async () => {
    const bulky = await bag([{ variantId: shop.bulky.id }]);
    const refused = (await expectDomainError(ready(bulky), "VALIDATION_ERROR")) as DomainFailure;
    expect(refused.fieldErrors?.[0]?.field).toBe("parcel");

    const session = await bag([{ variantId: shop.cleanser.id }]);
    const quoted = await ready(session, { email: null });
    expect(Object.keys(quoted.quote).sort()).toEqual(
      ["amountRwf", "checkoutId", "checkoutRevision", "currency", "id", "serviceDescription", "tariffVersion", "validUntil"],
    );
    expect(quoted.quote.amountRwf).toBe(2_100);
    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoted.quote.id } });
    expect([quote.primaryBandFeeRwf, quote.extraStopFeeRwf, quote.extraStopRateRwf]).toEqual([null, null, null]);
    expect(quote.originLocationId).toBe(shop.location.id);

    const { attemptId } = await pay(session, quoted);
    await drainJobs();
    await settleAndDrain();
    const order = await orderOf(attemptId);
    expect(order.state).toBe("PAID");
    expect(order).toMatchObject({
      primarySellerId: shop.seller.id, primaryDeliveryRwf: null, extraStopDeliveryRwf: null, extraStopRateRwfSnapshot: null,
      estimatedDeliveryWindow: null, deliveryRwf: 2_100n, effectiveDeliveryRwf: 2_100n,
    });
    const slices = await slicesOf(order.id);
    expect(slices.map((s) => [s.sellerType, s.state, s.legDeliveryRwf])).toEqual([["FIRST_PARTY", "ACCEPTED", null]]);
    expect(await db().deliveryQuoteLeg.count()).toBe(0);
    expect(await db().fulfillment.count()).toBe(0);
    expect(await db().fulfillmentStop.count()).toBe(0);
    expect(await slaJobs()).toEqual([]);
    expect(await paidNotices()).toEqual([]);
  });
});

describe("requestQuote with the marketplace open", () => {
  it("quotes BeautyBOX plus four shops as one bag: a leg per seller and one normal fee, the extra pickups absorbed", async () => {
    await openMarketplace();
    const vendors: PilotShop[] = [];
    for (let i = 0; i < 4; i++) vendors.push(await pilotShop({ lat: -1.945 - i * 0.002, lng: 30.065 + i * 0.002 }));
    const session = await bag([{ variantId: shop.cleanser.id }, ...vendors.map((v) => ({ variantId: v.variantId }))]);

    const quoted = await ready(session);
    // The shopper's quote keeps its Phase 1 shape (the API contract's Quote allows no other field).
    expect(Object.keys(quoted.quote).sort()).toEqual(
      ["amountRwf", "checkoutId", "checkoutRevision", "currency", "id", "serviceDescription", "tariffVersion", "validUntil"],
    );
    // Every leg is 5.0 km to the fixture pin: RWF 2,100 once, and nothing for the four extra pickups (DR-174 item 3).
    expect(quoted.quote.amountRwf).toBe(2_100);
    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoted.quote.id } });
    expect(quote).toMatchObject({ amountRwf: 2_100n, primaryBandFeeRwf: 2_100n, extraStopFeeRwf: 0n, extraStopRateRwf: 0n, distanceMetres: 5_000 });

    const legs = await db().deliveryQuoteLeg.findMany({ where: { quoteId: quote.id } });
    expect(legs).toHaveLength(5);
    const expected = new Map([[shop.seller.id, shop.location.id], ...vendors.map((v) => [v.sellerId, v.locationId] as const)]);
    for (const leg of legs) {
      expect(leg.originLocationId, leg.sellerId).toBe(expected.get(leg.sellerId));
      const location = await db().dispatchLocation.findUniqueOrThrow({ where: { id: leg.originLocationId } });
      expect(leg).toMatchObject({ originVersion: location.version, originLat: location.lat, originLng: location.lng, distanceMetres: 5_000, legBandFeeRwf: 2_100n });
    }
    // The quote row keeps BeautyBOX's active location as its origin, as in Phase 1: the legs hold the pickups.
    expect(quote).toMatchObject({ originLocationId: shop.location.id, originVersion: shop.location.version });
  });

  it("refuses a fifth shop", async () => {
    await openMarketplace();
    const vendors: PilotShop[] = [];
    for (let i = 0; i < 5; i++) vendors.push(await pilotShop());
    const session = await bag(vendors.map((v) => ({ variantId: v.variantId })));
    const refused = (await expectDomainError(ready(session), "VALIDATION_ERROR")) as DomainFailure;
    expect(refused.message).toMatch(/up to 4 shops/);
    expect(await db().deliveryQuote.count()).toBe(0);
  });

  it("refuses shops more than 12 km apart", async () => {
    await openMarketplace();
    const west = await pilotShop({ lat: -1.94, lng: 30.06 });
    const east = await pilotShop({ lat: -1.94, lng: 30.19 }); // about 14.5 km east
    const session = await bag([{ variantId: west.variantId }, { variantId: east.variantId }]);
    const refused = (await expectDomainError(ready(session), "VALIDATION_ERROR")) as DomainFailure;
    expect(refused.message).toMatch(/too far apart/);

    // Positive control: the same two shops are fine once the limit covers them.
    await settings({ max_inter_vendor_spread_km: 15 });
    expect((await ready(session)).quote.amountRwf).toBe(2_100);
  });

  it("applies the bag limits: total units, bulky items, and never special handling", async () => {
    await openMarketplace({ max_bag_total_units: 3, max_bag_bulky_items: 1 });
    const vendor = await pilotShop();

    const tooMany = await bag([{ variantId: shop.cleanser.id, quantity: 2 }, { variantId: vendor.variantId, quantity: 2 }]);
    expect(((await expectDomainError(ready(tooMany), "VALIDATION_ERROR")) as DomainFailure).message).toMatch(/One bag holds up to 3 items/);

    // One bulky item may travel now (it was refused with the marketplace off); two are over the limit.
    const oneBulky = await bag([{ variantId: shop.bulky.id }, { variantId: vendor.variantId }]);
    expect((await ready(oneBulky)).quote.amountRwf).toBe(2_100);
    const twoBulky = await bag([{ variantId: shop.bulky.id, quantity: 2 }]);
    expect(((await expectDomainError(ready(twoBulky), "VALIDATION_ERROR")) as DomainFailure).message).toMatch(/up to 1 bulky items/);

    const special = await createProduct({
      sellerId: shop.seller.id, locationId: shop.location.id, categorySlug: "skincare", slug: "special-item", title: "Special Item",
      brand: "Test Brand", description: "Test product", dataOrigin: "SYNTHETIC_DEMO",
      variants: [{ sku: "T-SPECIAL", priceRwf: 9_000, parcelClass: "SPECIAL_HANDLING", lots: [{ quantity: 2 }] }],
    });
    const fragile = await bag([{ variantId: special.variants[0]!.id }]);
    const refused = (await expectDomainError(ready(fragile), "VALIDATION_ERROR")) as DomainFailure;
    expect(refused.fieldErrors?.[0]?.field).toBe("parcel");
  });

  it("charges the extra-stop rate per extra pickup when it is not absorbed", async () => {
    await openMarketplace();
    const a = await pilotShop();
    const b = await pilotShop();
    setExtraStopFeeAbsorbedForTests(false);
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: a.variantId }, { variantId: b.variantId }]);
    const quoted = await ready(session);
    // RWF 2,100 for the dearest leg, plus RWF 1,000 (settings.extraStopDeliveryRwf) for each of the two other pickups.
    expect(quoted.quote.amountRwf).toBe(4_100);
    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoted.quote.id } });
    expect(quote).toMatchObject({ amountRwf: 4_100n, primaryBandFeeRwf: 2_100n, extraStopFeeRwf: 2_000n, extraStopRateRwf: 1_000n });

    const { attemptId } = await pay(session, quoted);
    expect(await orderOf(attemptId)).toMatchObject({
      deliveryRwf: 4_100n, effectiveDeliveryRwf: 4_100n, primaryDeliveryRwf: 2_100n, extraStopDeliveryRwf: 2_000n, extraStopRateRwfSnapshot: 1_000n,
    });
  });

  it("routes each leg from its own origin and charges the farthest one", async () => {
    await openMarketplace();
    const near = await pilotShop({ lat: -1.95, lng: 30.1 });
    const far = await pilotShop({ lat: -1.94, lng: 30.05 });
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: near.variantId }, { variantId: far.variantId }]);
    const quoted = await ready(session, { destination: KIMIRONKO });

    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoted.quote.id } });
    const legs = await db().deliveryQuoteLeg.findMany({ where: { quoteId: quote.id } });
    const leg = (sellerId: string) => legs.find((l) => l.sellerId === sellerId)!;
    expect(new Set(legs.map((l) => l.distanceMetres)).size).toBe(3);
    expect(leg(far.sellerId).distanceMetres!).toBeGreaterThan(leg(shop.seller.id).distanceMetres!);
    expect(leg(shop.seller.id).distanceMetres!).toBeGreaterThan(leg(near.sellerId).distanceMetres!);
    expect(leg(far.sellerId).legBandFeeRwf).toBeGreaterThan(leg(near.sellerId).legBandFeeRwf);
    expect(quote).toMatchObject({
      originLocationId: shop.location.id, distanceMetres: leg(far.sellerId).distanceMetres,
      amountRwf: leg(far.sellerId).legBandFeeRwf, primaryBandFeeRwf: leg(far.sellerId).legBandFeeRwf, extraStopFeeRwf: 0n,
    });
  });

  it("fails closed for a shop without an active approved dispatch point, an unreachable pin and a provider outage", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    await expectDomainError(ready(session, { destination: DEST_ROUTE_DOWN }), "PROVIDER_UNAVAILABLE");
    await expectDomainError(ready(session, { destination: DEST_OUTSIDE }), "OUTSIDE_COVERAGE");

    await db().dispatchLocation.update({ where: { id: vendor.locationId }, data: { approvalState: "PROPOSED" } });
    await expectDomainError(ready(session), "STOCK_CHANGED");
    expect(await db().deliveryQuote.count()).toBe(0);
    expect(await db().deliveryQuoteLeg.count()).toBe(0);
  });
});

describe("the delivery window (DR-175, DR-094)", () => {
  const base = { sameDayCutoffKigali: "16:30", shopClosingBufferMinutes: 60 };
  const open = [HOURS_PRESETS.EVERY_DAY.hours];
  const kigali = (hhmm: string) => new Date(`2026-12-22T${hhmm}:00+02:00`);

  it("never makes up a same-day promise when none is set", () => {
    for (const deliveryPromise of [null, "", "   "]) {
      expect(estimateDeliveryWindow({ settings: { ...base, deliveryPromise }, hasThirdPartyShop: true, shopHours: open, at: kigali("10:00") }))
        .toEqual({ window: "SAME_DAY", label: null, reason: "BEFORE_CUTOFF" });
      expect(estimateDeliveryWindow({ settings: { ...base, deliveryPromise }, hasThirdPartyShop: false, shopHours: [], at: kigali("18:00") }))
        .toEqual({ window: "SAME_DAY", label: null, reason: "FIRST_PARTY_ONLY" });
    }
    expect(estimateDeliveryWindow({ settings: { ...base, deliveryPromise: " Delivered today in Kigali " }, hasThirdPartyShop: true, shopHours: open, at: kigali("10:00") }))
      .toEqual({ window: "SAME_DAY", label: "Delivered today in Kigali", reason: "BEFORE_CUTOFF" });
  });

  it("moves a bag with a marketplace shop to the next morning after 16:30, or when a shop's hours are missing", () => {
    const settingsRow = { ...base, deliveryPromise: "Delivered today in Kigali" };
    expect(estimateDeliveryWindow({ settings: settingsRow, hasThirdPartyShop: true, shopHours: open, at: kigali("16:30") }).window).toBe("SAME_DAY");
    expect(estimateDeliveryWindow({ settings: settingsRow, hasThirdPartyShop: true, shopHours: open, at: kigali("16:31") }))
      .toEqual({ window: "NEXT_MORNING", label: "Next morning in Kigali", reason: "AFTER_CUTOFF" });
    // Only BeautyBOX's own goods: the 16:30 cutoff does not apply.
    expect(estimateDeliveryWindow({ settings: settingsRow, hasThirdPartyShop: false, shopHours: [], at: kigali("16:31") }).window).toBe("SAME_DAY");
    for (const shopHours of [[], [null], [HOURS_PRESETS.EVERY_DAY.hours, null]]) {
      expect(estimateDeliveryWindow({ settings: settingsRow, hasThirdPartyShop: true, shopHours, at: kigali("10:00") }))
        .toEqual({ window: "NEXT_MORNING", label: "Next morning in Kigali", reason: "SHOP_CLOSED" });
    }
  });

  it("stores next morning on an order paid at 16:31 Kigali time", async () => {
    await openMarketplace({ delivery_promise: "Delivered today in Kigali" });
    const vendor = await pilotShop();
    moveClockToKigali("16:31");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const { attemptId } = await pay(session, await ready(session));
    expect((await orderOf(attemptId)).estimatedDeliveryWindow).toBe("Next morning in Kigali");
  });

  it("stores the configured promise before the cutoff, nothing when none is set, and next morning for a shop without hours", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const noHours = await pilotShop(NEAR_BEAUTYBOX, { hours: null });
    moveClockToKigali("10:00");

    const unpromised = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    expect((await orderOf((await pay(unpromised, await ready(unpromised))).attemptId)).estimatedDeliveryWindow).toBeNull();

    await settings({ delivery_promise: "Delivered today in Kigali" });
    const promised = await bag([{ variantId: shop.lipBrownie.id }, { variantId: vendor.variantId }]);
    expect((await orderOf((await pay(promised, await ready(promised))).attemptId)).estimatedDeliveryWindow).toBe("Delivered today in Kigali");

    const closed = await bag([{ variantId: noHours.variantId }]);
    expect((await orderOf((await pay(closed, await ready(closed))).attemptId)).estimatedDeliveryWindow).toBe("Next morning in Kigali");
  });
});

describe("startPayment with the marketplace open", () => {
  it("needs the recipient's e-mail for a bag with a shop's item, but not for BeautyBOX's own goods", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const mixed = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const quoted = await ready(mixed, { email: null });
    const refused = (await expectDomainError(pay(mixed, quoted), "VALIDATION_ERROR")) as DomainFailure;
    // The same field name the recipient form validates (validateRecipient), so the form shows it on the e-mail input.
    expect(refused.fieldErrors).toEqual([{ field: "recipient.email", message: expect.stringMatching(/e-mail/) }]);
    expect(await db().order.count()).toBe(0);

    // BeautyBOX's own goods: e-mail stays optional (DR-100), and the bag has its one leg.
    const own = await bag([{ variantId: shop.cleanser.id }]);
    const ownQuote = await ready(own, { email: null });
    const legs = await db().deliveryQuoteLeg.findMany({ where: { quoteId: ownQuote.quote.id } });
    expect(legs.map((l) => [l.sellerId, l.originLocationId])).toEqual([[shop.seller.id, shop.location.id]]);
    const { attemptId } = await pay(own, ownQuote);
    expect(await applyVerifiedSuccess(attemptId, verified(ownQuote.total))).toBe("APPLIED");
    const order = await orderOf(attemptId);
    expect(order).toMatchObject({ state: "PAID", recipientEmail: null, primaryDeliveryRwf: 2_100n, extraStopDeliveryRwf: 0n });
    // No shop on the order: no rider stops, SLA check or seller notice.
    expect(await db().fulfillment.count()).toBe(0);
    expect(await slaJobs()).toEqual([]);
    expect(await paidNotices()).toEqual([]);
  });

  it("refuses a quote whose shop dispatch point changed, was switched off or lost its approval", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const quoted = await ready(session);
    const original = await db().dispatchLocation.findUniqueOrThrow({ where: { id: vendor.locationId } });
    const set = (data: { version?: number; isActive?: boolean; approvalState?: "APPROVED" | "PROPOSED" }) =>
      db().dispatchLocation.update({ where: { id: vendor.locationId }, data });

    await set({ version: original.version + 1 });
    await expectDomainError(pay(session, quoted), "QUOTE_INVALID");
    await set({ version: original.version, isActive: false });
    await expectDomainError(pay(session, quoted), "QUOTE_INVALID");
    await set({ isActive: true, approvalState: "PROPOSED" });
    await expectDomainError(pay(session, quoted), "QUOTE_INVALID");
    expect(await db().order.count()).toBe(0);

    // Positive control: the very same quote is paid once the dispatch point is as it was quoted.
    await set({ approvalState: "APPROVED" });
    expect((await pay(session, quoted)).replayed).toBe(false);
  });

  it("freezes the legs on the slices and the fee parts and delivery window on the order", async () => {
    await openMarketplace({ delivery_promise: "Delivered today in Kigali" });
    const near = await pilotShop({ lat: -1.95, lng: 30.1 });
    const far = await pilotShop({ lat: -1.94, lng: 30.05 });
    await db().seller.update({ where: { id: far.sellerId }, data: { commissionBpsOverride: 1_250 } });
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: near.variantId, quantity: 3 }, { variantId: far.variantId }]);
    const quoted = await ready(session, { destination: KIMIRONKO });
    const legs = await db().deliveryQuoteLeg.findMany({ where: { quoteId: quoted.quote.id } });
    const legFee = (sellerId: string) => legs.find((l) => l.sellerId === sellerId)!.legBandFeeRwf;

    const { attemptId } = await pay(session, quoted);
    const order = await orderOf(attemptId);
    expect(order).toMatchObject({
      state: "AWAITING_PAYMENT",
      sellerId: shop.seller.id,
      primarySellerId: far.sellerId,
      originLocationId: shop.location.id,
      distanceMetres: legs.find((l) => l.sellerId === far.sellerId)!.distanceMetres,
      deliveryRwf: legFee(far.sellerId),
      effectiveDeliveryRwf: legFee(far.sellerId),
      primaryDeliveryRwf: legFee(far.sellerId),
      extraStopDeliveryRwf: 0n,
      extraStopRateRwfSnapshot: 0n,
      estimatedDeliveryWindow: "Delivered today in Kigali",
      isDeliveryOverridden: false,
      totalRwf: 15_000n + 3_000n + 1_000n + legFee(far.sellerId),
    });

    const slices = await slicesOf(order.id);
    const slice = (sellerId: string) => slices.find((s) => s.sellerId === sellerId)!;
    expect(slices).toHaveLength(3);
    expect(slices.every((s) => s.state === "AWAITING_PAYMENT" && s.slaDeadlineAt === null && s.commissionRule === "LR1")).toBe(true);
    expect(slice(shop.seller.id)).toMatchObject({
      sellerType: "FIRST_PARTY", sliceIndex: 1, subtotalRwf: 15_000n, commissionBps: 0, commissionRwf: 0n, vendorNetRwf: 15_000n, legDeliveryRwf: legFee(shop.seller.id),
    });
    // Default commission 10%: RWF 300 of 3,000.
    expect(slice(near.sellerId)).toMatchObject({
      sellerType: "THIRD_PARTY", subtotalRwf: 3_000n, commissionBps: 1_000, commissionRwf: 300n, vendorNetRwf: 2_700n, legDeliveryRwf: legFee(near.sellerId),
    });
    // The shop's own rate, 12.5%: RWF 125 of 1,000.
    expect(slice(far.sellerId)).toMatchObject({
      sellerType: "THIRD_PARTY", subtotalRwf: 1_000n, commissionBps: 1_250, commissionRwf: 125n, vendorNetRwf: 875n, legDeliveryRwf: legFee(far.sellerId),
    });
    // The shops' stock is reserved at their own dispatch points.
    for (const vendor of [near, far]) {
      const lots = await db().inventoryLot.findMany({ where: { variantId: vendor.variantId } });
      expect(lots.map((l) => [l.locationId, l.reservedQty])).toEqual([[vendor.locationId, vendor === near ? 3 : 1]]);
    }
  });
});

describe("applyVerifiedSuccess for a bag with shops", () => {
  async function paidBag() {
    await openMarketplace();
    const a = await pilotShop();
    const b = await pilotShop();
    // Mid-morning: both shops are open (08:00 to 20:00), so open minutes and clock minutes agree.
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: a.variantId, quantity: 2 }, { variantId: b.variantId }]);
    const quoted = await ready(session);
    const { attemptId } = await pay(session, quoted, { phone: PHONES.success });
    return { a, b, quoted, attemptId };
  }

  it("accepts BeautyBOX's slice, opens the shops' slices with the 60-open-minute deadline, plans the pickups and queues the check and the notice once", async () => {
    // The fake e-mail provider (the test default sends nothing at all): accepted messages are kept in `sent`.
    const email = new FakeEmailAdapter({ persist: false });
    setAdaptersForTests({ email });
    const { a, b, quoted, attemptId } = await paidBag();
    await drainJobs();
    await settleAndDrain();

    const order = await orderOf(attemptId);
    expect(order).toMatchObject({ state: "PAID", paymentState: "PAID" });
    const paidAt = order.paidAt!;
    const slices = await slicesOf(order.id);
    const own = slices.find((s) => s.sellerType === "FIRST_PARTY")!;
    const theirs = slices.filter((s) => s.sellerType === "THIRD_PARTY");
    expect(own).toMatchObject({ state: "ACCEPTED", slaDeadlineAt: null });
    expect(own.acceptedAt).not.toBeNull();
    expect(theirs.map((s) => s.sellerId).sort()).toEqual([a.sellerId, b.sellerId].sort());
    for (const slice of theirs) {
      expect(slice).toMatchObject({ state: "PAID_PENDING_ACCEPT", acceptedAt: null, slaNudgeSentAt: null, slaAlertSentAt: null });
      // The cancel deadline, stored at once: 60 minutes of the shop's opening hours after payment
      // (DR-175; settings.vendorAcceptSlaMinutes = 30 is the call alert, the cancel is twice that).
      expect(slice.slaDeadlineAt).toEqual(addOpenMinutes(paidAt, 60, EVERY_DAY));
      expect(slice.slaDeadlineAt?.getTime()).toBe(paidAt.getTime() + 60 * MINUTE);
    }

    // One rider trip with a stop per slice; only the shops' stops carry a pickup code.
    const fulfillments = await db().fulfillment.findMany({ where: { orderId: order.id } });
    expect(fulfillments.map((f) => [f.sequence, f.state])).toEqual([[1, "UNASSIGNED"]]);
    const stops = await db().fulfillmentStop.findMany({ where: { orderId: order.id }, orderBy: { sequence: "asc" } });
    expect(stops.map((s) => s.vendorOrderId)).toEqual(slices.map((s) => s.id));
    expect(stops.every((s) => s.fulfillmentId === fulfillments[0]!.id && s.state === "PENDING_PACK")).toBe(true);
    for (const stop of stops) {
      const coded = stop.vendorOrderId !== own.id;
      expect(stop.pickupCodeHash !== null, stop.vendorOrderId).toBe(coded);
      expect(stop.pickupCodeEncrypted !== null, stop.vendorOrderId).toBe(coded);
    }

    // Exactly one SLA check per shop slice (startVendorOrderSla queues it; payment queues no second
    // one), first due at the nudge, 15 open minutes after payment, and carrying when the clock started.
    const checks = await slaJobs();
    expect(checks.map((j) => j.uniqueIntentKey).sort()).toEqual(theirs.map((s) => vendorOrderSlaKey(s.id)).sort());
    for (const check of checks) {
      expect(theirs.some((s) => s.id === check.entityId)).toBe(true);
      expect(check.dueAt).toEqual(addOpenMinutes(paidAt, 15, EVERY_DAY));
      expect(check.dueAt.getTime()).toBe(paidAt.getTime() + 15 * MINUTE);
      expect(check.payload).toEqual({ startedAt: paidAt.toISOString() });
      expect(check.completedAt).toBeNull();
    }
    // One seller notice per shop slice, to the shop owner's address, each with one send. The send
    // has a real template (VENDOR_ORDER_PAID), so the fake e-mail provider accepts it: SENT, never
    // FAILED with MESSAGE_UNAVAILABLE.
    const notices = await paidNotices();
    expect(notices.map((n) => n.dedupeKey).sort()).toEqual(theirs.map((s) => `vendor-order-paid:${s.id}`).sort());
    for (const notice of notices) {
      const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: notice.sellerId } });
      expect(notice.recipientEmail).toBe(member.email);
      expect(notice).toMatchObject({ state: "SENT", failedReason: null });
      expect(notice.sentAt).not.toBeNull();
      const sends = await db().outboxJob.findMany({ where: { type: "VENDOR_NOTIFICATION_SEND", entityId: notice.id } });
      expect(sends).toMatchObject([{ state: "SUCCEEDED", lastErrorCode: null }]);
      expect(email.sent.filter((m) => m.to === member.email)).toMatchObject([{ messageIntentId: notice.id, subject: "BeautyBOX - New paid order" }]);
    }

    // A repeated webhook changes nothing.
    const before = { order: order.version, slices: slices.map((s) => s.version) };
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("DUPLICATE");
    expect((await orderOf(attemptId)).version).toBe(before.order);
    expect((await slicesOf(order.id)).map((s) => s.version)).toEqual(before.slices);
    expect(await db().fulfillment.count()).toBe(1);
    expect(await db().fulfillmentStop.count()).toBe(3);
    expect(await slaJobs()).toHaveLength(2);
    expect(await paidNotices()).toHaveLength(2);
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(2);
  });

  it("allocates again from the shops' own stock when the reservation had been released", async () => {
    const { a, b, quoted, attemptId } = await paidBag();
    expect(await releaseReservationStillUnresolved(attemptId)).toBe("RELEASED");
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("APPLIED");

    const order = await orderOf(attemptId);
    expect(order.state).toBe("PAID");
    expect((await slicesOf(order.id)).map((s) => s.state)).toEqual(["ACCEPTED", "PAID_PENDING_ACCEPT", "PAID_PENDING_ACCEPT"]);
    for (const vendor of [a, b]) {
      const lots = await db().inventoryLot.findMany({ where: { variantId: vendor.variantId } });
      expect(lots.map((l) => [l.locationId, l.reservedQty, l.committedQty])).toEqual([[vendor.locationId, 0, vendor === a ? 2 : 1]]);
    }
    expect(await db().fulfillmentStop.count()).toBe(3);
    expect(await slaJobs()).toHaveLength(2);
  });

  it("on a stock hold leaves the shops' slices unopened: no deadline, stops, SLA check or notice", async () => {
    const { a, quoted, attemptId } = await paidBag();
    expect(await releaseReservationStillUnresolved(attemptId)).toBe("RELEASED");
    // The shop's stock is gone by the time the payment is verified.
    await db().inventoryLot.updateMany({ where: { variantId: a.variantId }, data: { isActive: false } });
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("ON_HOLD");

    const order = await orderOf(attemptId);
    expect(order).toMatchObject({ state: "ON_HOLD", holdReason: "STOCK_UNAVAILABLE", paymentState: "PAID" });
    const slices = await slicesOf(order.id);
    expect(slices.map((s) => [s.sellerType, s.state, s.slaDeadlineAt])).toEqual([
      ["FIRST_PARTY", "ON_HOLD", null],
      ["THIRD_PARTY", "AWAITING_PAYMENT", null],
      ["THIRD_PARTY", "AWAITING_PAYMENT", null],
    ]);
    expect(await db().fulfillment.count()).toBe(0);
    expect(await db().fulfillmentStop.count()).toBe(0);
    expect(await slaJobs()).toEqual([]);
    expect(await paidNotices()).toEqual([]);
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(0);
    expect(await db().refundCase.count({ where: { orderId: order.id, source: "STOCK_HOLD" } })).toBe(1);
  });

  it("counts the acceptance clock in the shop's opening hours: paid ten minutes before closing, the deadline and the first check fall the next morning", async () => {
    await openMarketplace();
    const vendor = await pilotShop(); // open every day 08:00 to 20:00
    moveClockToKigali("19:50");
    const session = await bag([{ variantId: vendor.variantId }]);
    const { attemptId } = await pay(session, await ready(session));
    await drainJobs();
    await settleAndDrain();

    const order = await orderOf(attemptId);
    const paidAt = order.paidAt!;
    const [slice] = await slicesOf(order.id);
    // Under ten open minutes are left today; the rest of the clock runs from 08:00 tomorrow, twelve closed hours later.
    const closedOvernight = 12 * 60 * MINUTE;
    expect(slice).toMatchObject({ state: "PAID_PENDING_ACCEPT" });
    expect(slice!.slaDeadlineAt).toEqual(addOpenMinutes(paidAt, 60, EVERY_DAY));
    expect(slice!.slaDeadlineAt!.getTime()).toBe(paidAt.getTime() + 60 * MINUTE + closedOvernight);
    const checks = await slaJobs();
    expect(checks.map((j) => j.uniqueIntentKey)).toEqual([vendorOrderSlaKey(slice!.id)]);
    expect(checks[0]!.dueAt.getTime()).toBe(paidAt.getTime() + 15 * MINUTE + closedOvernight);
  });

  it("sends the notice to the shop's contact e-mail when it has no active owner, and skips a shop with no address without holding up its slice", async () => {
    await openMarketplace();
    const withContact = await pilotShop();
    const noAddress = await pilotShop();
    await db().sellerMembership.updateMany({ where: { sellerId: { in: [withContact.sellerId, noAddress.sellerId] } }, data: { isActive: false } });
    await db().seller.update({ where: { id: withContact.sellerId }, data: { contactEmail: "shop-contact@example.test" } });
    await db().seller.update({ where: { id: noAddress.sellerId }, data: { contactEmail: null } });
    const email = new FakeEmailAdapter({ persist: false });
    setAdaptersForTests({ email });
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: withContact.variantId }, { variantId: noAddress.variantId }]);
    const { attemptId } = await pay(session, await ready(session));
    await drainJobs();
    await settleAndDrain();

    const order = await orderOf(attemptId);
    expect(order.state).toBe("PAID");
    // Both slices are open with their deadline, pickup stop and SLA check, whether or not a notice could be sent.
    const slices = await slicesOf(order.id);
    expect(slices.map((s) => s.state)).toEqual(["PAID_PENDING_ACCEPT", "PAID_PENDING_ACCEPT"]);
    expect(slices.every((s) => s.slaDeadlineAt !== null)).toBe(true);
    expect(await db().fulfillmentStop.count({ where: { orderId: order.id, state: "PENDING_PACK" } })).toBe(2);
    expect((await slaJobs()).map((j) => j.entityId).sort()).toEqual(slices.map((s) => s.id).sort());
    // One notice only: to the contact address. The shop without any address has no notice and no send job.
    const notices = await paidNotices();
    expect(notices).toMatchObject([{ sellerId: withContact.sellerId, recipientEmail: "shop-contact@example.test", state: "SENT", failedReason: null }]);
    expect(await db().vendorNotification.count({ where: { sellerId: noAddress.sellerId } })).toBe(0);
    expect(await db().outboxJob.count({ where: { type: "VENDOR_NOTIFICATION_SEND" } })).toBe(1);
    expect(email.sent.filter((m) => m.subject === "BeautyBOX - New paid order").map((m) => m.to)).toEqual(["shop-contact@example.test"]);
  });

  it("keeps the open slice of a shop suspended after the payment was confirmed; Operations cancels it and the rest goes on", async () => {
    const { a, b, attemptId } = await paidBag();
    await drainJobs();
    await settleAndDrain();
    // The payment is confirmed and the slices are open when the shop is suspended. A shop suspended before
    // that never gets its slice (DR-219, phase2-payment-shop-stops.test.ts).
    await db().seller.update({ where: { id: a.sellerId }, data: { status: "SUSPENDED" } });
    await drainJobs();

    const order = await orderOf(attemptId);
    expect(order.state).toBe("PAID");
    const slices = await slicesOf(order.id);
    const sliceA = slices.find((s) => s.sellerId === a.sellerId)!;
    const sliceB = slices.find((s) => s.sellerId === b.sellerId)!;
    // A paid order in flight: the slice stays open until Operations decide.
    expect(sliceA).toMatchObject({ state: "PAID_PENDING_ACCEPT", supersededAt: null });
    expect(sliceA.slaDeadlineAt).not.toBeNull();

    const ops = await staffIdentity("OPERATIONS");
    const result = await cancelSuspendedSliceAndDispatch(
      ops, { orderId: order.id, vendorOrderId: sliceA.id, expectedVersion: order.version, reason: "Shop suspended after payment" }, key(), null,
    );
    // Shop A: 2 x RWF 1,000 owed back. One normal delivery fee still covers the rest, so nothing drops.
    expect(result).toMatchObject({
      vendorOrderId: sliceA.id, state: "CANCELLED_BEFORE_PICKUP", obligationRwf: 2_000, orderCancelled: false, needsShopperChoice: false, orderState: "PAID",
    });
    expect(result.remainingVendorOrderIds.sort()).toEqual(slices.filter((s) => s.id !== sliceA.id).map((s) => s.id).sort());
    expect((await slicesOf(order.id)).find((s) => s.id === sliceA.id)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "Shop suspended after payment" });
    expect(await db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId: sliceA.id } })).toMatchObject({ state: "CANCELLED", pickupCodeHash: null, pickupCodeEncrypted: null });
    expect(await db().refundObligation.findMany({ where: { orderId: order.id } })).toMatchObject([{ source: "PARTIAL_CANCEL", vendorOrderId: sliceA.id, amountRwf: 2_000n }]);
    const lots = await db().inventoryLot.findMany({ where: { variantId: a.variantId } });
    expect(lots.map((l) => [l.reservedQty, l.committedQty])).toEqual([[0, 0]]);
    // The other shop is untouched and still has its pickup.
    expect((await slicesOf(order.id)).find((s) => s.id === sliceB.id)!.state).toBe("PAID_PENDING_ACCEPT");
    expect(await db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId: sliceB.id } })).toMatchObject({ state: "PENDING_PACK" });
    expect((await orderOf(attemptId)).state).toBe("PAID");
  });
});

describe("a payment that is not applied leaves the shops' slices unopened", () => {
  /** BeautyBOX's goods plus one shop's, quoted and ready to pay. */
  async function mixedBag() {
    await openMarketplace();
    const vendor = await pilotShop();
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    return { vendor, session };
  }
  const shopSlices = async (orderId: string) => (await slicesOf(orderId)).filter((s) => s.sellerType === "THIRD_PARTY");

  it("MISMATCH: an amount other than the agreed total", async () => {
    const { session } = await mixedBag();
    const quoted = await ready(session);
    const { attemptId } = await pay(session, quoted, { phone: PHONES.neverSettles });
    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total - 500))).toBe("MISMATCH");

    const order = await orderOf(attemptId);
    expect(order).toMatchObject({ state: "ON_HOLD", holdReason: "PAYMENT_REVIEW", paymentState: "EXCEPTION" });
    expect((await shopSlices(order.id)).map((s) => [s.state, s.slaDeadlineAt, s.supersededAt])).toEqual([["AWAITING_PAYMENT", null, null]]);
    expect(await shopTraces()).toEqual(NO_TRACES);
  });

  it("AFTER_CANCELLATION: the order was cancelled before the payment was verified", async () => {
    const { session } = await mixedBag();
    const quoted = await ready(session);
    const { attemptId } = await pay(session, quoted, { phone: PHONES.neverSettles });
    const unpaid = await orderOf(attemptId);
    const ops = await staffIdentity("OPERATIONS");
    await applyOrderCommand(ops, unpaid.id, { action: "CANCEL", expectedVersion: unpaid.version, reason: "The customer changed their mind" }, key(), null);
    const before = (await shopSlices(unpaid.id)).map((s) => [s.state, s.slaDeadlineAt, s.version]);

    expect(await applyVerifiedSuccess(attemptId, verified(quoted.total))).toBe("AFTER_CANCELLATION");
    const order = await orderOf(attemptId);
    expect(order).toMatchObject({ state: "CANCELLED", paymentState: "PAID" });
    // The payment changes nothing on the shop's slice: it is never opened for the seller.
    const after = await shopSlices(order.id);
    expect(after.map((s) => [s.state, s.slaDeadlineAt, s.version])).toEqual(before);
    expect(after.map((s) => s.state)).not.toContain("PAID_PENDING_ACCEPT");
    expect(after.every((s) => s.slaDeadlineAt === null)).toBe(true);
    expect(await shopTraces()).toEqual(NO_TRACES);
    expect(await db().refundCase.count({ where: { orderId: order.id, source: "CANCELLATION" } })).toBe(1);
  });

  it("REVIEW: a superseded payment intent was collected", async () => {
    const { session } = await mixedBag();
    const first = await pay(session, await ready(session), { phone: PHONES.fail });
    await drainJobs();
    await settleAndDrain();
    // The shopper tries again: a new revision of the order, still unpaid.
    const again = await ready(session);
    const second = await pay(session, again, { phone: PHONES.neverSettles });
    const order = await orderOf(second.attemptId);
    expect(order).toMatchObject({ state: "AWAITING_PAYMENT", snapshotRevision: 2 });

    expect(await applyVerifiedSuccess(first.attemptId, verified(again.total))).toBe("REVIEW");
    // Neither the superseded revision's slice nor the current one is opened.
    const theirs = await shopSlices(order.id);
    expect(theirs.map((s) => [s.snapshotRevision, s.state, s.slaDeadlineAt, s.supersededAt !== null])).toEqual([
      [1, "AWAITING_PAYMENT", null, true],
      [2, "AWAITING_PAYMENT", null, false],
    ]);
    expect((await orderOf(second.attemptId)).state).toBe("AWAITING_PAYMENT");
    expect(await shopTraces()).toEqual(NO_TRACES);
    expect(await db().refundCase.count({ where: { orderId: order.id, source: "PAYMENT_REVIEW" } })).toBe(1);
  });

  it("OVERPAYMENT: a second collection for an order already paid opens nothing more", async () => {
    const { session } = await mixedBag();
    const first = await pay(session, await ready(session), { phone: PHONES.fail });
    await drainJobs();
    await settleAndDrain();
    const again = await ready(session);
    const second = await pay(session, again);
    await drainJobs();
    await settleAndDrain();
    const order = await orderOf(second.attemptId);
    expect(order.state).toBe("PAID");
    // The applied payment opened the current slice once: one trip, two stops (BeautyBOX's and the shop's), one check, one notice.
    const opened = await shopTraces();
    expect(opened).toEqual({ fulfillments: 1, stops: 2, slaChecks: 1, notices: 1, noticeSends: 1 });
    const before = (await slicesOf(order.id)).map((s) => [s.id, s.state, s.version, s.slaDeadlineAt]);

    expect(await applyVerifiedSuccess(first.attemptId, verified(again.total))).toBe("OVERPAYMENT");
    expect((await slicesOf(order.id)).map((s) => [s.id, s.state, s.version, s.slaDeadlineAt])).toEqual(before);
    expect((await shopSlices(order.id)).map((s) => [s.snapshotRevision, s.state])).toEqual([[1, "AWAITING_PAYMENT"], [2, "PAID_PENDING_ACCEPT"]]);
    expect(await shopTraces()).toEqual(opened);
    expect(await db().refundCase.count({ where: { orderId: order.id, source: "OVERPAYMENT" } })).toBe(1);
  });
});

describe("review fixes: quote to payment (Task 6)", () => {
  it("refuses the payment when the shop was suspended, paused or hidden after the quote, and takes it once the shop sells again", async () => {
    await openMarketplace();
    const vendor = await pilotShop();
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const quoted = await ready(session);
    const set = (data: { status?: "APPROVED" | "SUSPENDED"; isPaused?: boolean; visibleToShoppers?: boolean }) =>
      db().seller.update({ where: { id: vendor.sellerId }, data });

    for (const [stopped, selling] of [
      [{ status: "SUSPENDED" }, { status: "APPROVED" }],
      [{ isPaused: true }, { isPaused: false }],
      [{ visibleToShoppers: false }, { visibleToShoppers: true }],
    ] as const) {
      await set(stopped);
      // The shop's item is no longer for sale: the shopper is sent back to the basket, and nothing is charged.
      await expectDomainError(pay(session, quoted), "STOCK_CHANGED");
      await set(selling);
    }
    expect(await db().order.count()).toBe(0);
    expect(await db().paymentAttempt.count()).toBe(0);
    expect((await db().inventoryLot.findMany({ where: { variantId: vendor.variantId } })).map((l) => l.reservedQty)).toEqual([0]);

    // Positive control: the very same quote is paid once the shop sells again.
    expect((await pay(session, quoted)).replayed).toBe(false);
  });

  it("counts BeautyBOX's own dispatch point in the 12 km spread only when the bag has BeautyBOX's goods", async () => {
    await openMarketplace();
    const east: Point = { lat: -1.94, lng: 30.19 };
    const far = await pilotShop(east);
    expect(haversineMetres(pointOf(shop.location), east)).toBeGreaterThan(12_000);

    // The shop's goods alone: BeautyBOX's location is not a pickup, so there is nothing to be far from.
    const alone = await bag([{ variantId: far.variantId }]);
    const quoted = await ready(alone);
    expect(quoted.quote.amountRwf).toBe(2_100);
    expect((await legsOf(quoted.quote.id)).map((l) => l.sellerId)).toEqual([far.sellerId]);

    // With BeautyBOX's goods in the bag its location is a pickup too, more than 12 km from the shop.
    const mixed = await bag([{ variantId: shop.cleanser.id }, { variantId: far.variantId }]);
    const refused = (await expectDomainError(ready(mixed), "VALIDATION_ERROR")) as DomainFailure;
    expect(refused.message).toMatch(/too far apart/);

    // Positive control: the same mixed bag is quoted once the limit covers the distance, with both legs.
    await settings({ max_inter_vendor_spread_km: 15 });
    const allowed = await ready(mixed);
    expect((await legsOf(allowed.quote.id)).map((l) => l.sellerId).sort()).toEqual([shop.seller.id, far.sellerId].sort());
  });

  it("evaluates the delivery window again at payment: quoted before 16:30, paid after it", async () => {
    await openMarketplace({ delivery_promise: "Delivered today in Kigali" });
    const vendor = await pilotShop();
    moveClockToKigali("16:28");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const quoted = await ready(session);
    advanceSeconds(4 * 60); // 16:32: past the cutoff, the quote still valid
    const { attemptId } = await pay(session, quoted);
    expect((await orderOf(attemptId)).estimatedDeliveryWindow).toBe("Next morning in Kigali");

    // Control: quoted and paid before the cutoff keeps the same-day promise.
    moveClockToKigali("16:20");
    const early = await bag([{ variantId: shop.lipBrownie.id }, { variantId: vendor.variantId }]);
    const earlyQuote = await ready(early);
    advanceSeconds(4 * 60); // 16:24
    expect((await orderOf((await pay(early, earlyQuote)).attemptId)).estimatedDeliveryWindow).toBe("Delivered today in Kigali");
  });
});

describe("OVERRIDE_DELIVERY_FEE on an unpaid multi-origin order", () => {
  /** A bag of BeautyBOX's goods and one shop's whose first payment failed, quoted again by the shopper. */
  async function failedThenRequoted(opts: { destination?: Point; shopAt?: Point } = {}) {
    await openMarketplace({ delivery_promise: "Delivered today in Kigali" });
    const vendor = await pilotShop(opts.shopAt);
    moveClockToKigali("10:00");
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: vendor.variantId }]);
    const first = await pay(session, await ready(session, opts), { phone: PHONES.fail });
    await drainJobs();
    await settleAndDrain();
    const requoted = await ready(session, opts);
    return { vendor, session, first, requoted, orderId: (await orderOf(first.attemptId)).id };
  }
  const order = (id: string) => db().order.findUniqueOrThrow({ where: { id } });

  it("copies the legs to the replacement quote, keeps the order payable through startPayment and keeps the fee overridden", async () => {
    setExtraStopFeeAbsorbedForTests(false);
    const { vendor, session, requoted, orderId } = await failedThenRequoted();
    const before = await order(orderId);
    // As quoted: RWF 2,100 for the leg plus RWF 1,000 for the one extra pickup.
    expect(before).toMatchObject({
      state: "AWAITING_PAYMENT", deliveryRwf: 3_100n, primaryDeliveryRwf: 2_100n, extraStopDeliveryRwf: 1_000n, extraStopRateRwfSnapshot: 1_000n, isDeliveryOverridden: false,
    });
    const quotedLegs = await legsOf(requoted.quote.id);
    expect(quotedLegs.map((l) => l.sellerId).sort()).toEqual([shop.seller.id, vendor.sellerId].sort());

    await overrideDeliveryFee(orderId, 2_600);

    const checkout = await db().checkout.findUniqueOrThrow({ where: { id: before.checkoutId } });
    const replacementId = checkout.currentQuoteId!;
    expect(replacementId).not.toBe(requoted.quote.id);
    expect(await db().deliveryQuote.findUniqueOrThrow({ where: { id: requoted.quote.id } })).toMatchObject({ state: "SUPERSEDED" });
    expect(await db().deliveryQuote.findUniqueOrThrow({ where: { id: replacementId } })).toMatchObject({ state: "VALID", amountRwf: 2_600n, checkoutRevision: checkout.revision });
    // The same pickups, on the replacement quote: one leg per seller with the dispatch point as it was quoted.
    const leg = (l: (typeof quotedLegs)[number]) => [l.sellerId, l.originLocationId, l.originVersion, String(l.originLat), String(l.originLng), l.distanceMetres, l.legBandFeeRwf];
    expect((await legsOf(replacementId)).map(leg)).toEqual(quotedLegs.map(leg));
    expect(await legsOf(requoted.quote.id)).toHaveLength(2);
    // The order follows the staff-set fee: one whole fee, no extra-stop part, pointing at the replacement quote.
    const overridden = await order(orderId);
    expect(overridden).toMatchObject({
      state: "AWAITING_PAYMENT", deliveryQuoteId: replacementId, deliveryRwf: 2_600n, effectiveDeliveryRwf: 2_600n, totalRwf: before.productsRwf + 2_600n,
      primaryDeliveryRwf: 2_600n, extraStopDeliveryRwf: 0n, extraStopRateRwfSnapshot: 0n, isDeliveryOverridden: true,
    });

    // Staff can request the payment (READY), and startPayment takes the replacement quote.
    const total = Number(before.productsRwf) + 2_600;
    expect(await staffPaymentReadiness(orderId)).toEqual({ kind: "READY", expectedRevision: checkout.revision, quoteId: replacementId, totalRwf: total });
    const { attemptId } = await pay(session, { checkout: requoted.checkout, quote: { ...requoted.quote, id: replacementId, amountRwf: 2_600 }, total });
    const pending = await orderOf(attemptId);
    expect(pending).toMatchObject({
      id: orderId, deliveryQuoteId: replacementId, deliveryRwf: 2_600n, effectiveDeliveryRwf: 2_600n, primaryDeliveryRwf: 2_600n, extraStopDeliveryRwf: 0n,
      extraStopRateRwfSnapshot: 0n, isDeliveryOverridden: true, primarySellerId: before.primarySellerId, estimatedDeliveryWindow: "Delivered today in Kigali",
    });
    // The slices keep each seller's own quoted leg, for the refund of a later partial cancel.
    const live = (await slicesOf(orderId)).filter((s) => s.supersededAt === null);
    expect(live.map((s) => [s.sellerId, s.legDeliveryRwf]).sort()).toEqual(quotedLegs.map((l) => [l.sellerId, l.legBandFeeRwf]).sort());

    await drainJobs();
    await settleAndDrain();
    expect(await orderOf(attemptId)).toMatchObject({ state: "PAID", totalRwf: BigInt(total), isDeliveryOverridden: true });
    expect(live.length).toBe(2);
    expect((await slicesOf(orderId)).filter((s) => s.supersededAt === null).map((s) => s.state)).toEqual(["ACCEPTED", "PAID_PENDING_ACCEPT"]);
  });

  it("a fresh quote replaces the staff-set fee: the order is no longer marked overridden", async () => {
    const { session, orderId } = await failedThenRequoted();
    await overrideDeliveryFee(orderId, 2_600);
    expect(await order(orderId)).toMatchObject({ isDeliveryOverridden: true, primaryDeliveryRwf: 2_600n });

    // The shopper recalculates delivery: the tariff's fee again, with its own parts.
    const fresh = await ready(session);
    const { attemptId } = await pay(session, fresh);
    expect(await orderOf(attemptId)).toMatchObject({
      id: orderId, deliveryQuoteId: fresh.quote.id, deliveryRwf: 2_100n, effectiveDeliveryRwf: 2_100n, primaryDeliveryRwf: 2_100n, extraStopDeliveryRwf: 0n,
      extraStopRateRwfSnapshot: 0n, isDeliveryOverridden: false,
    });
  });

  it("retried with BeautyBOX's goods alone on a Phase 1 quote: the marketplace parts and the override are cleared", async () => {
    // The shop's leg is the farthest, so the first revision charges its leg (primarySellerId is the shop).
    const { vendor, session, orderId } = await failedThenRequoted({ destination: KIMIRONKO, shopAt: { lat: -1.94, lng: 30.05 } });
    await overrideDeliveryFee(orderId, 3_300);
    expect(await order(orderId)).toMatchObject({
      primarySellerId: vendor.sellerId, primaryDeliveryRwf: 3_300n, extraStopDeliveryRwf: 0n, extraStopRateRwfSnapshot: 0n,
      estimatedDeliveryWindow: "Delivered today in Kigali", isDeliveryOverridden: true,
    });

    // The marketplace closes and the shopper removes the shop's item: the next quote is a Phase 1 quote, without legs.
    await settings({ marketplace_enabled: false });
    const cart = await getCartView(session);
    await removeCartLine(session, { variantId: vendor.variantId, expectedVersion: cart.version }, key());
    const again = await ready(session, { destination: KIMIRONKO });
    expect(await legsOf(again.quote.id)).toEqual([]);
    const second = await pay(session, again);

    const retried = await orderOf(second.attemptId);
    expect(retried).toMatchObject({
      id: orderId, state: "AWAITING_PAYMENT", snapshotRevision: 2, deliveryQuoteId: again.quote.id,
      deliveryRwf: BigInt(again.quote.amountRwf), effectiveDeliveryRwf: BigInt(again.quote.amountRwf),
      primarySellerId: shop.seller.id, primaryDeliveryRwf: null, extraStopDeliveryRwf: null, extraStopRateRwfSnapshot: null,
      estimatedDeliveryWindow: null, isDeliveryOverridden: false,
    });
    const slices = await slicesOf(orderId);
    expect(slices.filter((s) => s.supersededAt === null).map((s) => [s.sellerType, s.snapshotRevision, s.legDeliveryRwf])).toEqual([["FIRST_PARTY", 2, null]]);
    expect(slices.filter((s) => s.sellerType === "THIRD_PARTY").every((s) => s.supersededAt !== null && s.state === "AWAITING_PAYMENT")).toBe(true);

    // Paid: only superseded shop slices are left, so nothing is opened or planned for a shop.
    await drainJobs();
    await settleAndDrain();
    expect((await orderOf(second.attemptId)).state).toBe("PAID");
    expect((await slicesOf(orderId)).filter((s) => s.sellerType === "THIRD_PARTY").map((s) => s.state)).toEqual(["AWAITING_PAYMENT"]);
    expect(await shopTraces()).toEqual(NO_TRACES);
  });
});

describe("distance-band routing with several origins (ROUTING_PROVIDER=bands)", () => {
  const leg = (legs: Awaited<ReturnType<typeof legsOf>>, sellerId: string) => legs.find((l) => l.sellerId === sellerId)!;

  it("prices each leg by the straight line from its own origin, keeps the distances and charges the farthest leg", async () => {
    setAdaptersForTests({ routing: new BandsRoutingAdapter() });
    await openMarketplace();
    const nearPoint: Point = { lat: DEST_5KM.lat + 0.005, lng: DEST_5KM.lng }; // about 0.6 km from the pin
    const farPoint: Point = { lat: DEST_5KM.lat, lng: DEST_5KM.lng - 0.063 }; // about 7 km from the pin
    const near = await pilotShop(nearPoint);
    const far = await pilotShop(farPoint);
    const session = await bag([{ variantId: shop.cleanser.id }, { variantId: near.variantId }, { variantId: far.variantId }]);
    const quoted = await ready(session);

    const legs = await legsOf(quoted.quote.id);
    const origins = new Map<string, Point>([[shop.seller.id, pointOf(shop.location)], [near.sellerId, nearPoint], [far.sellerId, farPoint]]);
    expect(legs).toHaveLength(3);
    for (const [sellerId, origin] of origins) {
      const distanceMetres = Math.round(haversineMetres(origin, DEST_5KM));
      expect(leg(legs, sellerId), sellerId).toMatchObject({ distanceMetres, legBandFeeRwf: BigInt(bandForDistanceKm(distanceMetres / 1000)!.feeRwf) });
    }
    expect(leg(legs, near.sellerId).legBandFeeRwf).toBe(1_500n); // 0-2 km
    expect(leg(legs, far.sellerId).legBandFeeRwf).toBe(3_000n); // 6-8 km
    const farthest = [...legs].sort((a, b) => b.distanceMetres! - a.distanceMetres!)[0]!;
    expect(new Set(legs.map((l) => l.distanceMetres)).size).toBe(3);
    const quote = await db().deliveryQuote.findUniqueOrThrow({ where: { id: quoted.quote.id } });
    expect(quote).toMatchObject({
      routeProvider: "BANDS", distanceMetres: farthest.distanceMetres, amountRwf: farthest.legBandFeeRwf, primaryBandFeeRwf: farthest.legBandFeeRwf,
      extraStopFeeRwf: 0n, extraStopRateRwf: 0n,
    });
    expect(quoted.quote.amountRwf).toBe(Number(farthest.legBandFeeRwf));

    // startPayment charges the same leg the quote chose: the farthest one.
    const { attemptId } = await pay(session, quoted);
    expect(await orderOf(attemptId)).toMatchObject({ primarySellerId: farthest.sellerId, primaryDeliveryRwf: farthest.legBandFeeRwf, deliveryRwf: farthest.legBandFeeRwf });
  });

  it("gives no quote when one leg is beyond 20 km: that distance needs a staff-set fee", async () => {
    setAdaptersForTests({ routing: new BandsRoutingAdapter() });
    await openMarketplace({ max_inter_vendor_spread_km: 30 });
    const near = await pilotShop({ lat: DEST_5KM.lat + 0.005, lng: DEST_5KM.lng });
    const remotePoint: Point = { lat: DEST_5KM.lat + 0.19, lng: DEST_5KM.lng }; // about 21 km north of the pin
    expect(haversineMetres(remotePoint, DEST_5KM)).toBeGreaterThan(20_000);
    const remote = await pilotShop(remotePoint);

    const session = await bag([{ variantId: near.variantId }, { variantId: remote.variantId }]);
    const refused = (await expectDomainError(ready(session), "DELIVERY_REQUIRES_STAFF_REVIEW")) as DomainFailure;
    expect(refused.fieldErrors?.[0]?.field).toBe("destination");
    // One leg that cannot be priced fails the whole quote: nothing is stored for the leg that could.
    expect(await db().deliveryQuote.count()).toBe(0);
    expect(await db().deliveryQuoteLeg.count()).toBe(0);

    // Positive control: the near shop alone is quoted in its own band.
    const alone = await bag([{ variantId: near.variantId }]);
    expect((await ready(alone)).quote.amountRwf).toBe(1_500);
  });
});
