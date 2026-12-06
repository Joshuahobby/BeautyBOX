import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import {
  bulkSetPublication,
  getStaffProduct,
  listStaffProducts,
  replaceProductDraft,
  setPublication,
  staffCatalogCounts,
  staffCatalogQueue,
  type StaffProductView,
} from "@/modules/catalog/admin";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  advanceSeconds,
  expectDomainError,
  key,
  resetDatabase,
  seedShop,
  type Shop,
} from "./harness";

// Staff → Catalog (DR-097): search, category and state filters with counts, batched loading
// that matches the single-product view, return to draft (CC-33), and bulk retries.

let shop: Shop;
let ops: StaffIdentity;

async function staff(): Promise<StaffIdentity> {
  const authUserId = randomUUID();
  const m = await db().staffMember.create({
    data: {
      authUserId,
      email: `catalog-${authUserId.slice(0, 6)}@example.test`,
      displayName: "Catalog Ops",
      role: "OPERATIONS",
    },
  });
  return {
    staffId: m.id,
    authUserId,
    role: m.role,
    displayName: m.displayName,
    email: m.email,
    roleVersion: m.roleVersion,
  };
}

const productIdOf = async (variantId: string) =>
  (await db().variant.findUniqueOrThrow({ where: { id: variantId } }))
    .productId;
const titles = (items: StaffProductView[]) =>
  items.map((p) => p.product.title).sort();
const auditCount = (productId: string) =>
  db().auditEvent.count({
    where: { entityType: "product", entityId: productId },
  });

async function publication(
  productId: string,
  state: "PUBLISHED" | "DRAFT" | "ARCHIVED",
  reason = "Test",
) {
  const { version } = await getStaffProduct(productId);
  return setPublication(
    ops,
    productId,
    { expectedVersion: version, state, reason },
    key(),
    null,
  );
}

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  ops = await staff();
});

describe("staff catalog list", () => {
  it("counts products per state and filters by state, search and category", async () => {
    expect(await staffCatalogCounts({})).toEqual({
      states: { DRAFT: 1, PUBLISHED: 4, ARCHIVED: 0 },
      total: 5,
    });
    expect(titles((await staffCatalogQueue({ state: "DRAFT" })).items)).toEqual(
      ["Draft Item"],
    );

    // Name (any case), brand, and SKU (typed in lower case, part of a variant's SKU).
    expect(titles((await staffCatalogQueue({ q: "cLeAnSeR" })).items)).toEqual([
      "Test Cleanser",
    ]);
    expect(titles((await staffCatalogQueue({ q: "lip-royal" })).items)).toEqual(
      ["Test Lip"],
    );
    expect((await staffCatalogQueue({ q: "test brand" })).items).toHaveLength(
      5,
    );
    expect(
      (await staffCatalogQueue({ q: "nothing like this" })).items,
    ).toHaveLength(0);

    const makeup = await db().category.findUniqueOrThrow({
      where: { slug: "makeup" },
    });
    expect(
      titles((await staffCatalogQueue({ categoryId: makeup.id })).items),
    ).toEqual(["Test Lip"]);
    expect(await staffCatalogCounts({ categoryId: makeup.id })).toEqual({
      states: { DRAFT: 0, PUBLISHED: 1, ARCHIVED: 0 },
      total: 1,
    });
    // A parent category includes its subcategories: Skincare covers Cleansers.
    const skincare = await db().category.findUniqueOrThrow({
      where: { slug: "skincare" },
    });
    expect(
      titles((await staffCatalogQueue({ categoryId: skincare.id })).items),
    ).toEqual(["Bulky Item", "Draft Item", "Last Unit Serum", "Test Cleanser"]);
    // Counts follow the search, so each tab shows how many match it.
    expect(await staffCatalogCounts({ q: "item" })).toEqual({
      states: { DRAFT: 1, PUBLISHED: 1, ARCHIVED: 0 },
      total: 2,
    });
  });

  it("pages most recently changed first, and starts again when the cursor does not match the filter", async () => {
    const draftId = await productIdOf(shop.draft.id);
    advanceSeconds(60);
    await publication(draftId, "ARCHIVED");

    const first = await staffCatalogQueue({ limit: 2 });
    expect(first.items[0]!.product.id).toBe(draftId);
    expect(first.nextCursor).toBe(first.items[1]!.product.id);
    const second = await staffCatalogQueue({
      limit: 2,
      cursor: first.nextCursor,
    });
    expect(second.items).toHaveLength(2);
    expect(second.items.map((p) => p.product.id)).not.toContain(
      first.items[1]!.product.id,
    );
    const all = [
      ...first.items,
      ...second.items,
      ...(await staffCatalogQueue({ limit: 2, cursor: second.nextCursor }))
        .items,
    ];
    expect(new Set(all.map((p) => p.product.id)).size).toBe(5);

    // The archived product is not in the "In the shop" list, so its id is no cursor there.
    const published = await staffCatalogQueue({
      state: "PUBLISHED",
      limit: 2,
      cursor: draftId,
    });
    expect(published.items).toHaveLength(2);
    expect(published.items.every((p) => p.publishState === "PUBLISHED")).toBe(
      true,
    );
    // An unknown id starts from the first page instead of failing.
    expect(
      (await staffCatalogQueue({ cursor: randomUUID() })).items,
    ).toHaveLength(5);
  });

  it("loads the page in batches with the same result as the single-product view", async () => {
    const page = await listStaffProducts({ limit: 50 });
    expect(page.items).toHaveLength(5);
    for (const item of page.items)
      expect(item).toEqual(await getStaffProduct(item.product.id));
    const lip = page.items.find((p) => p.product.slug === "test-lip")!;
    expect(lip.variants.map((v) => v.sku)).toEqual([
      "T-LIP-BROWNIE",
      "T-LIP-ROYAL",
    ]);
  });
});

describe("return to draft (CC-33)", () => {
  it("withdraws a published product to draft and brings an archived product back for editing", async () => {
    const lipId = await productIdOf(shop.lipBrownie.id);
    const withdrawn = await publication(lipId, "DRAFT", "Repackaging");
    expect(withdrawn.publishState).toBe("DRAFT");
    const event = await db().auditEvent.findFirstOrThrow({
      where: { entityId: lipId, action: "PRODUCT_RETURNED_TO_DRAFT" },
    });
    expect(event.reason).toBe("Repackaging");
    expect(event.beforeSummary).toEqual({ publishState: "PUBLISHED" });

    const archived = await publication(lipId, "ARCHIVED");
    const editBody = (version: number) => ({
      expectedVersion: version,
      draft: {
        title: "Test Lip, renamed",
        slug: archived.product.slug,
        brand: archived.product.brand,
        categoryId: archived.categoryId,
        description: archived.product.description,
        variants: archived.variants.map((v) => ({
          id: v.id,
          sku: v.sku,
          attributes: v.attributes,
          priceRwf: v.priceRwf,
          isActive: v.isActive,
        })),
        media: [],
        contentReviewed: false,
        imageRightsConfirmed: false,
        isSynthetic: true,
      },
    });
    await expectDomainError(
      replaceProductDraft(ops, lipId, editBody(archived.version), key(), null),
      "ACTION_NOT_ALLOWED",
    );

    const restored = await publication(lipId, "DRAFT", "Selling again");
    expect(restored.publishState).toBe("DRAFT");
    const edited = await replaceProductDraft(
      ops,
      lipId,
      editBody(restored.version),
      key(),
      null,
    );
    expect(edited.product.title).toBe("Test Lip, renamed");
  });

  it("changes nothing when the product is already in the requested state", async () => {
    const draftId = await productIdOf(shop.draft.id);
    const before = await getStaffProduct(draftId);
    const events = await auditCount(draftId);
    const after = await publication(draftId, "DRAFT");
    expect(after.version).toBe(before.version);
    expect(await auditCount(draftId)).toBe(events);
  });
});

describe("bulk publication", () => {
  it("replays a retried bulk request instead of reporting key conflicts", async () => {
    const ids = [
      await productIdOf(shop.cleanser.id),
      await productIdOf(shop.bulky.id),
    ];
    const bulkKey = key();
    const first = await bulkSetPublication(
      ops,
      { productIds: ids, state: "ARCHIVED", reason: "Withdrawn demo" },
      bulkKey,
      null,
    );
    expect(first.map((r) => r.ok)).toEqual([true, true]);
    const versions = await Promise.all(
      ids.map(async (id) => (await getStaffProduct(id)).version),
    );
    const events = await Promise.all(ids.map(auditCount));

    const retry = await bulkSetPublication(
      ops,
      { productIds: ids, state: "ARCHIVED", reason: "Withdrawn demo" },
      bulkKey,
      null,
    );
    expect(retry).toEqual(first);
    expect(
      await Promise.all(
        ids.map(async (id) => (await getStaffProduct(id)).version),
      ),
    ).toEqual(versions);
    expect(await Promise.all(ids.map(auditCount))).toEqual(events);

    // The same key with a different request is still refused.
    const changed = await bulkSetPublication(
      ops,
      { productIds: ids, state: "ARCHIVED", reason: "Another reason" },
      bulkKey,
      null,
    );
    expect(changed.map((r) => (r.ok ? "ok" : r.code))).toEqual([
      "IDEMPOTENCY_CONFLICT",
      "IDEMPOTENCY_CONFLICT",
    ]);
  });

  it("explains which checks block publishing", async () => {
    const draftId = await productIdOf(shop.draft.id);
    const [result] = await bulkSetPublication(
      ops,
      { productIds: [draftId], state: "PUBLISHED", reason: "Launch" },
      key(),
      null,
    );
    expect(result).toMatchObject({ ok: false, code: "PUBLICATION_BLOCKED" });
    expect(
      result!.ok ? [] : result!.fieldErrors.map((f) => f.message),
    ).toContain("SYNTHETIC_RECORD");
  });
});
