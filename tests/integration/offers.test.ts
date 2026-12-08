import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { getProductBySlug, listProducts } from "@/modules/catalog/catalog";
import {
  bulkEndOffers,
  createOffers,
  endOffer,
  listStaffOffers,
  liveOffers,
  offerableProductsForStaff,
  staffOfferQueue,
  updateOffer,
} from "@/modules/catalog/offers";
import { getCartView } from "@/modules/cart/cart";
import { createProduct } from "@/modules/dev/fixtures";
import { ensureDesignCatalog, ensureDesignOffers } from "@/modules/dev/design-catalog";
import { ensureSyntheticCatalog } from "@/modules/dev/synthetic-catalog";
import { offerUnitPrice } from "@/lib/offer-price";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  addToCart,
  advanceSeconds,
  expectDomainError,
  key,
  newCustomer,
  pay,
  readyCheckout,
  resetDatabase,
  seedShop,
  type Shop,
} from "./harness";

// DR-073: real offers. The checkout charges the live offer price; an offer that ends is a
// price change the shopper sees before paying; staff cannot overlap offers on a product.

let shop: Shop;
let staff: StaffIdentity;

const iso = (offsetSeconds: number) => new Date(now().getTime() + offsetSeconds * 1000).toISOString();

async function productIdOf(slug: string) {
  return (await db().product.findUniqueOrThrow({ where: { slug } })).id;
}

async function offerOn(slug: string, percentOff: number, startIn = -3600, endIn = 86400) {
  return createOffers(
    staff,
    { productIds: [await productIdOf(slug)], campaign: "Test campaign", percentOff, startsAt: iso(startIn), endsAt: iso(endIn) },
    key(),
    null,
  );
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  const member = await db().staffMember.create({
    data: { authUserId: randomUUID(), email: `ops-${randomUUID().slice(0, 6)}@example.test`, displayName: "Offers OPS", role: "OPERATIONS" },
  });
  staff = { staffId: member.id, authUserId: member.authUserId, role: "OPERATIONS", displayName: member.displayName, email: member.email, roleVersion: 1 };
});

describe("offer price rule", () => {
  it("rounds to the nearest RWF 100 and never raises or zeroes a price", () => {
    expect(offerUnitPrice(18000, 25)).toBe(13500);
    expect(offerUnitPrice(9500, 20)).toBe(7600);
    expect(offerUnitPrice(15000, 0)).toBe(15000);
    expect(offerUnitPrice(500, 5)).toBe(500); // 475 rounds back up to 500: no effect
  });
});

describe("live offers (DR-073)", () => {
  it("are charged through cart, checkout, quote, payment and the order line", async () => {
    await offerOn("test-cleanser", 20);
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 2);
    const cart = await getCartView(session);
    const line = cart.lines[0]!;
    expect(line.unitPriceRwf).toBe(12000);
    expect(line.regularUnitPriceRwf).toBe(15000);
    expect(line.offerPercentOff).toBe(20);
    expect(line.issues).not.toContain("PRICE_CHANGED");
    expect(cart.subtotalRwf).toBe(24000);

    const ready = await readyCheckout(session);
    expect(ready.total).toBe(24000 + ready.quote.amountRwf);
    const attempt = await pay(session, ready);
    const order = await db().order.findFirstOrThrow({ where: { checkoutId: ready.checkout.id }, include: { lines: true } });
    expect(Number(order.lines[0]!.unitPriceRwf)).toBe(12000);
    expect(Number(order.lines[0]!.lineTotalRwf)).toBe(24000);
    expect(attempt).toBeTruthy();
  });

  it("that end while the item is in the cart are reported as a price change", async () => {
    await offerOn("test-cleanser", 20, -3600, 600);
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    expect((await getCartView(session)).lines[0]!.unitPriceRwf).toBe(12000);
    advanceSeconds(601);
    const line = (await getCartView(session)).lines[0]!;
    expect(line.unitPriceRwf).toBe(15000);
    expect(line.regularUnitPriceRwf).toBeNull();
    expect(line.previousUnitPriceRwf).toBe(12000);
    expect(line.issues).toContain("PRICE_CHANGED");
  });

  it("set the catalogue price, its filters and its price sort", async () => {
    await offerOn("test-cleanser", 40); // 15,000 -> 9,000
    const product = (await getProductBySlug("test-cleanser"))!;
    expect(product.offer).toMatchObject({ percentOff: 40, campaign: "Test campaign" });
    expect(product.variants[0]).toMatchObject({ priceRwf: 9000, regularPriceRwf: 15000 });
    const cheap = await listProducts({ maxPriceRwf: 10000 });
    expect(cheap.items.map((p) => p.slug)).toContain("test-cleanser");
    const sorted = await listProducts({ sort: "PRICE_ASC" });
    const slugs = sorted.items.map((p) => p.slug);
    expect(slugs.indexOf("test-cleanser")).toBeLessThan(slugs.indexOf("test-lip"));
    const plain = (await getProductBySlug("test-lip"))!;
    expect(plain.offer).toBeNull();
    expect(plain.variants[0]!.regularPriceRwf).toBeNull();
  });

  it("do not apply before they start", async () => {
    await offerOn("test-cleanser", 20, 3600, 7200);
    expect((await getProductBySlug("test-cleanser"))!.variants[0]!.priceRwf).toBe(15000);
    expect((await listStaffOffers())[0]!.status).toBe("SCHEDULED");
    advanceSeconds(3601);
    expect((await getProductBySlug("test-cleanser"))!.variants[0]!.priceRwf).toBe(12000);
  });
});

describe("staff offers", () => {
  it("cannot overlap on a product, and an ended offer stops at once", async () => {
    const [offer] = await offerOn("test-cleanser", 10);
    await expectDomainError(offerOn("test-cleanser", 30, 3600, 7200), "VALIDATION_ERROR");
    const ended = await endOffer(staff, offer!.id, { expectedVersion: offer!.version, reason: "Supplier price changed" }, key(), null);
    expect(ended.status).toBe("ENDED");
    expect((await liveOffers(db(), [await productIdOf("test-cleanser")])).size).toBe(0);
    await expectDomainError(
      endOffer(staff, offer!.id, { expectedVersion: ended.version, reason: "Again" }, key(), null),
      "ACTION_NOT_ALLOWED",
    );
    // The period is free again once the earlier offer has ended.
    await offerOn("test-cleanser", 30, 3600, 7200);
    const audits = await db().auditEvent.count({ where: { entityType: "offer" } });
    expect(audits).toBe(3);
  });

  it("edits a scheduled or live offer with audit trail, conflict checks, and price updates", async () => {
    const [offer] = await offerOn("test-cleanser", 20, -3600, 86400);
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    expect((await getCartView(session)).lines[0]!.unitPriceRwf).toBe(12000);

    // Edit percentage and campaign; updates cart price and records audit event.
    const updated = await updateOffer(
      staff,
      offer!.id,
      {
        expectedVersion: offer!.version,
        campaign: "Refreshed campaign",
        percentOff: 10,
        startsAt: offer!.startsAt,
        endsAt: iso(172800),
        reason: "Margin adjustment",
      },
      key(),
      null,
    );
    expect(updated.version).toBe(2);
    expect(updated.campaign).toBe("Refreshed campaign");
    expect(updated.percentOff).toBe(10);
    expect((await getProductBySlug("test-cleanser"))!.variants[0]!.priceRwf).toBe(13500);
    const lineAfterEdit = (await getCartView(session)).lines[0]!;
    expect(lineAfterEdit.unitPriceRwf).toBe(13500);
    expect(lineAfterEdit.previousUnitPriceRwf).toBe(12000);
    expect(lineAfterEdit.issues).toContain("PRICE_CHANGED");

    // Identical values are a version-preserving no-op.
    const noop = await updateOffer(
      staff,
      offer!.id,
      {
        expectedVersion: updated.version,
        campaign: updated.campaign,
        percentOff: updated.percentOff,
        startsAt: updated.startsAt,
        endsAt: updated.endsAt,
        reason: "No change",
      },
      key(),
      null,
    );
    expect(noop.version).toBe(2);

    // Stale version fails with VERSION_CONFLICT.
    await expectDomainError(
      updateOffer(
        staff,
        offer!.id,
        {
          expectedVersion: 1,
          campaign: "Stale",
          percentOff: 15,
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          reason: "Stale edit",
        },
        key(),
        null,
      ),
      "VERSION_CONFLICT",
    );

    // Overlapping another offer on the same product fails.
    await offerOn("test-cleanser", 15, 200000, 300000);
    await expectDomainError(
      updateOffer(
        staff,
        offer!.id,
        {
          expectedVersion: updated.version,
          campaign: "Overlap",
          percentOff: 15,
          startsAt: updated.startsAt,
          endsAt: iso(250000),
          reason: "Overlap check",
        },
        key(),
        null,
      ),
      "VALIDATION_ERROR",
    );

    // Ended offers cannot be edited.
    const ended = await endOffer(staff, offer!.id, { expectedVersion: updated.version, reason: "Done" }, key(), null);
    await expectDomainError(
      updateOffer(
        staff,
        offer!.id,
        {
          expectedVersion: ended.version,
          campaign: "Too late",
          percentOff: 15,
          startsAt: updated.startsAt,
          endsAt: updated.endsAt,
          reason: "After end",
        },
        key(),
        null,
      ),
      "ACTION_NOT_ALLOWED",
    );

    const audits = await db().auditEvent.findMany({ where: { entityType: "offer", entityId: offer!.id, action: "OFFER_UPDATED" } });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.reason).toBe("Margin adjustment");
  });

  it("bulk-ends offers cleanly, replays idempotently, and frees windows immediately after early end", async () => {
    const [live] = await offerOn("test-cleanser", 20, -3600, 86400);
    const [scheduled] = await offerOn("test-lip", 15, 3600, 86400);
    const [alreadyEnded] = await offerOn("last-unit-serum", 10, -3600, 86400);
    await endOffer(staff, alreadyEnded!.id, { expectedVersion: alreadyEnded!.version, reason: "Already over" }, key(), null);

    // Ending a scheduled offer early or ending a live offer early lets a replacement live offer start immediately.
    const replacementId = await productIdOf("last-unit-serum");
    await createOffers(
      staff,
      { productIds: [replacementId], campaign: "Immediate replacement", percentOff: 12, startsAt: iso(-1800), endsAt: iso(43200) },
      key(),
      null,
    );

    const bulkKey = key();
    const res = await bulkEndOffers(staff, { offerIds: [live!.id, scheduled!.id, alreadyEnded!.id], reason: "End campaign" }, bulkKey, null);
    expect(res).toEqual([
      { offerId: live!.id, ok: true, status: "ENDED" },
      { offerId: scheduled!.id, ok: true, status: "ENDED" },
      expect.objectContaining({ offerId: alreadyEnded!.id, ok: false, code: "ACTION_NOT_ALLOWED" }),
    ]);

    // Retrying with the exact same key and reason replays the ended offers as ok.
    const replay = await bulkEndOffers(staff, { offerIds: [live!.id, scheduled!.id], reason: "End campaign" }, bulkKey, null);
    expect(replay).toEqual([
      { offerId: live!.id, ok: true, status: "ENDED" },
      { offerId: scheduled!.id, ok: true, status: "ENDED" },
    ]);
  });

  it("projects staffOfferQueue KPIs, tabs, SKU/campaign search, RWF rounding, and margin/shelf checks", async () => {
    await createProduct({
      sellerId: shop.seller.id,
      locationId: shop.location.id,
      categorySlug: "skincare",
      slug: "real-stocked-cream",
      title: "Real Stocked Cream",
      brand: "Her Majesty",
      description: "Verified real product",
      dataOrigin: "VERIFIED",
      variants: [{ sku: "REAL-STOCK-1", priceRwf: 10000, lots: [{ quantity: 7 }] }],
    });
    await createProduct({
      sellerId: shop.seller.id,
      locationId: shop.location.id,
      categorySlug: "skincare",
      slug: "real-empty-cream",
      title: "Real Empty Cream",
      brand: "Her Majesty",
      description: "Verified real product out of stock",
      dataOrigin: "VERIFIED",
      variants: [{ sku: "REAL-EMPTY-1", priceRwf: 10000, lots: [] }],
    });

    await offerOn("test-cleanser", 60, -3600, 43200); // Live, ending within 24h, steep discount >= 50%
    await offerOn("test-lip", 25, 3600, 86400); // Scheduled, >20% margin cap
    await offerOn("draft-item", 10, -3600, 86400); // Live, product is a draft
    await offerOn("real-empty-cream", 15, -3600, 86400); // Live, verified product out of stock
    const [ended] = await offerOn("last-unit-serum", 20, -3600, 86400);
    await endOffer(staff, ended!.id, { expectedVersion: ended!.version, reason: "Wrap up" }, key(), null);

    const current = await staffOfferQueue();
    expect(current.kpis.liveCount).toBe(3);
    expect(current.kpis.endingWithin24hCount).toBe(3);
    expect(current.kpis.scheduledCount).toBe(1);
    expect(current.kpis.globalAttentionCount).toBe(4);
    expect(current.counts).toMatchObject({ current: 4, LIVE: 3, SCHEDULED: 1, ENDED: 1, total: 5, attention: 4 });

    const cleanserRow = current.items.find((i) => i.productSlug === "test-cleanser")!;
    expect(cleanserRow.regularMinRwf).toBe(15000);
    expect(cleanserRow.offerMinRwf).toBe(6000);
    expect(cleanserRow.reviewFlags.map((f) => f.code)).toContain("STEEP_DISCOUNT");

    const emptyRow = current.items.find((i) => i.productSlug === "real-empty-cream")!;
    expect(emptyRow.reviewFlags.map((f) => f.code)).toContain("OUT_OF_STOCK");

    const bySku = await staffOfferQueue({ q: "t-lip-royal", status: "ALL" });
    expect(bySku.items).toHaveLength(1);
    expect(bySku.items[0]!.reviewFlags.map((f) => f.code)).toContain("ABOVE_MARGIN_CAP");

    const endedTab = await staffOfferQueue({ status: "ENDED" });
    expect(endedTab.items).toHaveLength(1);
    expect(endedTab.items[0]!.endedEarly).toBe(true);

    const flagged = await staffOfferQueue({ attention: true });
    expect(flagged.items).toHaveLength(4);

    const offerable = await offerableProductsForStaff();
    const realStockedOfferable = offerable.find((p) => p.title === "Real Stocked Cream")!;
    expect(realStockedOfferable.skus).toContain("REAL-STOCK-1");
    expect(realStockedOfferable.availableStock).toBe(7);
    const cleanserOfferable = offerable.find((p) => p.title === "Test Cleanser")!;
    expect(cleanserOfferable.skus).toContain("T-CLEANSER");
    expect(cleanserOfferable.isDemo).toBe(true);
    expect(cleanserOfferable.availableStock).toBe(10);
    expect(cleanserOfferable.activeOffers).toHaveLength(1);
  });

  it("refuses archived products and windows already over", async () => {
    await db().product.update({ where: { slug: "draft-item" }, data: { publishState: "ARCHIVED" } });
    await expectDomainError(offerOn("draft-item", 10), "VALIDATION_ERROR");
    await expectDomainError(offerOn("test-cleanser", 10, -7200, -3600), "VALIDATION_ERROR");
    expect(await db().offer.count()).toBe(0);
  });
});

describe("demo offers seed", () => {
  it("adds the design's season calendar once", async () => {
    const location = await db().dispatchLocation.findFirstOrThrow();
    const base = { sellerId: location.sellerId, locationId: location.id };
    await ensureSyntheticCatalog(base); // the base departments the design's categories sit in
    await ensureDesignCatalog(base);
    const at = new Date("2026-11-28T10:00:00Z");
    const first = await ensureDesignOffers(at);
    expect(first.offersAdded).toBeGreaterThan(40);
    expect(await ensureDesignOffers(at)).toEqual({ offersAdded: 0 });
    // Black Friday Weekend's eight deals.
    const bf = await db().offer.count({ where: { campaign: "Black Friday Weekend" } });
    expect(bf).toBe(8);
  });
});
