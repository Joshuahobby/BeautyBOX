import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { getProductBySlug, listProducts } from "@/modules/catalog/catalog";
import { createOffers, endOffer, listStaffOffers, liveOffers } from "@/modules/catalog/offers";
import { getCartView } from "@/modules/cart/cart";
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
