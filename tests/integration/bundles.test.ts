import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now, setClockForTests } from "@/modules/shared/clock";
import { applyBundlePlan, createBundle, endBundle, planBundles, updateBundle } from "@/modules/catalog/bundles";
import { createOffers } from "@/modules/catalog/offers";
import { getCartView } from "@/modules/cart/cart";
import { ensureDesignBundles, ensureDesignCatalog } from "@/modules/dev/design-catalog";
import { ensureSyntheticCatalog } from "@/modules/dev/synthetic-catalog";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  addToCart,
  expectDomainError,
  key,
  newCustomer,
  pay,
  readyCheckout,
  resetDatabase,
  seedShop,
  type Shop,
} from "./harness";

// DR-075: bundles. Each complete set in a cart pays, per product, the better of its offer
// price and its bundle price; the saving is charged at checkout and kept on the order line.

let shop: Shop;
let staff: StaffIdentity;

const iso = (offsetSeconds: number) => new Date(now().getTime() + offsetSeconds * 1000).toISOString();
const idOf = async (slug: string) => (await db().product.findUniqueOrThrow({ where: { slug } })).id;

async function cleanserAndLip(percentOff = 10) {
  return createBundle(
    staff,
    { name: "Test Set", percentOff, productIds: [await idOf("test-cleanser"), await idOf("test-lip")], startsAt: iso(-60), endsAt: null },
    key(),
    null,
  );
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  const member = await db().staffMember.create({
    data: { authUserId: randomUUID(), email: `ops-${randomUUID().slice(0, 6)}@example.test`, displayName: "Bundles OPS", role: "OPERATIONS" },
  });
  staff = { staffId: member.id, authUserId: member.authUserId, role: "OPERATIONS", displayName: member.displayName, email: member.email, roleVersion: 1 };
});

describe("bundles at checkout (DR-075)", () => {
  it("take the saving off complete sets, through payment and onto the order lines", async () => {
    await cleanserAndLip(10); // cleanser 15,000 -> 13,500; lip 12,000 -> 10,800
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 2);
    await addToCart(session, shop.lipBrownie.id, 1);
    const cart = await getCartView(session);
    const cleanser = cart.lines.find((l) => l.variantId === shop.cleanser.id)!;
    const lip = cart.lines.find((l) => l.variantId === shop.lipBrownie.id)!;
    expect(cleanser).toMatchObject({ unitPriceRwf: 15000, bundleSavingRwf: 1500, lineTotalRwf: 28500, bundleNames: ["Test Set"] });
    expect(lip).toMatchObject({ unitPriceRwf: 12000, bundleSavingRwf: 1200, lineTotalRwf: 10800 });
    expect(cart.subtotalRwf).toBe(28500 + 10800); // one set; the second cleanser pays full price

    const ready = await readyCheckout(session);
    expect(ready.total).toBe(39300 + ready.quote.amountRwf);
    await pay(session, ready);
    const order = await db().order.findFirstOrThrow({ where: { checkoutId: ready.checkout.id }, include: { lines: true } });
    expect(Number(order.productsRwf)).toBe(39300);
    const saved = Object.fromEntries(order.lines.map((l) => [l.sku, [Number(l.bundleSavingRwf), Number(l.lineTotalRwf)]]));
    expect(saved).toEqual({ "T-CLEANSER": [1500, 28500], "T-LIP-BROWNIE": [1200, 10800] });
  });

  it("never stack with an offer: each product keeps the better of the two", async () => {
    await cleanserAndLip(10);
    await createOffers(
      staff,
      { productIds: [await idOf("test-cleanser")], campaign: "Offer", percentOff: 20, startsAt: iso(-60), endsAt: iso(86400) },
      key(),
      null,
    );
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    await addToCart(session, shop.lipBrownie.id, 1);
    const cart = await getCartView(session);
    expect(cart.lines.find((l) => l.variantId === shop.cleanser.id)).toMatchObject({ unitPriceRwf: 12000, bundleSavingRwf: 0, lineTotalRwf: 12000 });
    expect(cart.lines.find((l) => l.variantId === shop.lipBrownie.id)).toMatchObject({ bundleSavingRwf: 1200, lineTotalRwf: 10800 });
  });

  it("stop at once when ended, and staff rules are enforced", async () => {
    const bundle = await cleanserAndLip(10);
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    await addToCart(session, shop.lipBrownie.id, 1);
    expect((await getCartView(session)).subtotalRwf).toBe(24300);
    const ended = await endBundle(staff, bundle.id, { expectedVersion: bundle.version, reason: "Supplier change" }, key(), null);
    expect(ended.status).toBe("ENDED");
    expect((await getCartView(session)).subtotalRwf).toBe(27000);
    await expectDomainError(endBundle(staff, bundle.id, { expectedVersion: ended.version, reason: "Again" }, key(), null), "ACTION_NOT_ALLOWED");

    // Archived products, and real mixed with demo, are refused.
    await db().product.update({ where: { slug: "draft-item" }, data: { publishState: "ARCHIVED" } });
    const input = async (slugs: string[]) => ({ name: "Bad", percentOff: 10, productIds: await Promise.all(slugs.map(idOf)), startsAt: iso(0), endsAt: null });
    await expectDomainError(createBundle(staff, await input(["test-cleanser", "draft-item"]), key(), null), "VALIDATION_ERROR");
    await db().product.update({ where: { slug: "test-lip" }, data: { dataOrigin: "VERIFIED" } });
    await expectDomainError(createBundle(staff, await input(["test-cleanser", "test-lip"]), key(), null), "VALIDATION_ERROR");
    expect(await db().auditEvent.count({ where: { entityType: "bundle" } })).toBe(2);
  });
});

describe("bundle seeds and plans", () => {
  it("add the design's four demo bundles once", async () => {
    const location = await db().dispatchLocation.findFirstOrThrow();
    const base = { sellerId: location.sellerId, locationId: location.id };
    await ensureSyntheticCatalog(base);
    await ensureDesignCatalog(base);
    expect(await ensureDesignBundles()).toEqual({ bundlesAdded: 4 });
    expect(await ensureDesignBundles()).toEqual({ bundlesAdded: 0 });
    const glow = await db().bundle.findFirstOrThrow({ where: { name: "Glow Routine" }, include: { items: true } });
    expect(glow).toMatchObject({ percentOff: 12, dataOrigin: "SYNTHETIC_DEMO", endsAt: null });
    expect(glow.items).toHaveLength(3);
  });

  it("plan real bundles with their prices, and create the new ones once", async () => {
    await db().product.updateMany({ where: { slug: { in: ["test-cleanser", "test-lip"] } }, data: { dataOrigin: "VERIFIED" } });
    const plan = [
      { name: "Real Set", percentOff: 10, slugs: ["test-cleanser", "test-lip"] },
      { name: "Demo Set", percentOff: 10, slugs: ["test-cleanser", "last-unit-serum"] },
      { name: "Missing Set", percentOff: 10, slugs: ["test-cleanser", "no-such-product"] },
    ];
    const lines = await planBundles(plan);
    expect(lines.map((l) => [l.name, l.status, l.regularSumRwf, l.bundlePriceRwf])).toEqual([
      ["Real Set", "NEW", 27000, 13500 + 10800],
      ["Demo Set", "NOT_REAL", null, null],
      ["Missing Set", "NOT_FOUND", null, null],
    ]);
    expect(await db().bundle.count()).toBe(0); // planning writes nothing
    expect(await applyBundlePlan(staff, lines)).toEqual({ created: 1 });
    expect((await planBundles(plan))[0]!.status).toBe("EXISTS");
    expect(await applyBundlePlan(staff, await planBundles(plan))).toEqual({ created: 0 });
  });
});

describe("bundle management", () => {
  it("edits price and schedule atomically, preserves the set and replays without another audit", async () => {
    const bundle = await cleanserAndLip();
    const productIds = bundle.products.map((p) => p.id);
    const input = {
      name: "Edited set",
      percentOff: 15,
      startsAt: iso(-60),
      endsAt: null,
      expectedVersion: bundle.version,
      reason: "Change the selection",
    };
    const requestKey = key();
    const updated = await updateBundle(
      staff,
      bundle.id,
      input,
      requestKey,
      null,
    );
    expect(updated).toMatchObject({
      name: "Edited set",
      percentOff: 15,
      version: 2,
      endsAt: null,
    });
    expect(updated.products.map((p) => p.id)).toEqual(productIds);
    expect(
      await updateBundle(staff, bundle.id, input, requestKey, null),
    ).toEqual(updated);
    const unchanged = await updateBundle(
      staff,
      bundle.id,
      { ...input, expectedVersion: updated.version },
      key(),
      null,
    );
    expect(unchanged.version).toBe(updated.version);
    expect(
      await db().auditEvent.count({
        where: { entityId: bundle.id, action: "BUNDLE_UPDATED" },
      }),
    ).toBe(1);
    const session = await newCustomer();
    await addToCart(session, shop.cleanser.id, 1);
    await addToCart(session, shop.lipBrownie.id, 1);
    // The existing pair uses the revised percentage and RWF 100 rounding.
    expect((await getCartView(session)).subtotalRwf).toBe(23000);
    await expectDomainError(
      updateBundle(staff, bundle.id, input, key(), null),
      "VERSION_CONFLICT",
    );
  });

  it("rejects invalid selections without partially updating a bundle", async () => {
    const bundle = await cleanserAndLip();
    const productIds = bundle.products.map((p) => p.id);
    const input = {
      name: "Changed",
      percentOff: 20,
      startsAt: iso(-60),
      endsAt: null,
      expectedVersion: bundle.version,
      reason: "Review",
    };
    await expectDomainError(
      createBundle(
        staff,
        { ...input, productIds: [productIds[0]!, productIds[0]!] },
        key(),
        null,
      ),
      "VALIDATION_ERROR",
    );
    await db().product.update({
      where: { id: productIds[0] },
      data: { publishState: "ARCHIVED" },
    });
    await expectDomainError(
      updateBundle(staff, bundle.id, input, key(), null),
      "VALIDATION_ERROR",
    );
    await db().product.update({
      where: { id: productIds[0] },
      data: { publishState: "PUBLISHED", dataOrigin: "VERIFIED" },
    });
    await expectDomainError(
      updateBundle(staff, bundle.id, input, key(), null),
      "VALIDATION_ERROR",
    );
    expect(
      await db().bundle.findUniqueOrThrow({ where: { id: bundle.id } }),
    ).toMatchObject({ name: "Test Set", version: 1, percentOff: 10 });
    expect(
      await db().auditEvent.count({ where: { action: "BUNDLE_UPDATED" } }),
    ).toBe(0);
  });

  it("allows one winner when editing and ending the same version concurrently", async () => {
    const bundle = await cleanserAndLip();
    const outcomes = await Promise.allSettled([
      updateBundle(
        staff,
        bundle.id,
        {
          name: "Concurrent edit",
          percentOff: 15,
          startsAt: bundle.startsAt,
          endsAt: null,
          expectedVersion: bundle.version,
          reason: "Edit",
        },
        key(),
        null,
      ),
      endBundle(
        staff,
        bundle.id,
        { expectedVersion: bundle.version, reason: "End" },
        key(),
        null,
      ),
    ]);
    expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = outcomes.find(
      (r) => r.status === "rejected",
    ) as PromiseRejectedResult;
    expect(failed.reason.code).toBe("VERSION_CONFLICT");
    expect(
      (await db().bundle.findUniqueOrThrow({ where: { id: bundle.id } }))
        .version,
    ).toBe(2);
  });

  it("recovers successful create and edit requests even after their window expires", async () => {
    const input = {
      name: "Short set",
      percentOff: 10,
      productIds: [await idOf("test-cleanser"), await idOf("test-lip")],
      startsAt: iso(-60),
      endsAt: iso(30),
    };
    const createKey = key();
    const bundle = await createBundle(staff, input, createKey, null);
    const { productIds: _ids, ...details } = input;
    const update = {
      ...details,
      name: "Short edited set",
      expectedVersion: bundle.version,
      reason: "Edit",
    };
    const updateKey = key();
    await updateBundle(staff, bundle.id, update, updateKey, null);
    const later = new Date(now().getTime() + 60_000);
    const restore = setClockForTests(() => later);
    try {
      expect((await createBundle(staff, input, createKey, null)).id).toBe(
        bundle.id,
      );
      expect(
        (await updateBundle(staff, bundle.id, update, updateKey, null)).status,
      ).toBe("ENDED");
      await expectDomainError(
        updateBundle(
          staff,
          bundle.id,
          { ...update, expectedVersion: 2, endsAt: null },
          key(),
          null,
        ),
        "ACTION_NOT_ALLOWED",
      );
    } finally {
      restore();
    }
  });
});
