import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { listManagedCategories, saveCategory, type CategoryFields } from "@/modules/catalog/categories-admin";
import { listStockLots } from "@/modules/inventory/admin";
import type { StaffIdentity } from "@/modules/staff/identity";
import { expectDomainError, key, resetDatabase, seedShop } from "./harness";

let ops: StaffIdentity;
const fields = (title: string, slug: string, parentId: string | null = null): CategoryFields => ({ title, slug, parentId, sortOrder: 0, isPublished: true });

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  const authUserId = randomUUID();
  const member = await db().staffMember.create({ data: { authUserId, email: `${authUserId}@example.test`, displayName: "Category Ops", role: "OPERATIONS" } });
  ops = { staffId: member.id, authUserId, role: member.role, displayName: member.displayName, email: member.email, roleVersion: member.roleVersion };
});

describe("staff category management", () => {
  it("creates, edits, hides and restores a category with audit and idempotent retries", async () => {
    const initial = fields("Tools", "test-tools");
    const request = { id: null, expected: null, fields: initial };
    const requestKey = key();
    await saveCategory(ops, request, requestKey);
    await saveCategory(ops, request, requestKey);
    const row = await db().category.findUniqueOrThrow({ where: { slug: initial.slug } });
    expect(await db().auditEvent.count({ where: { entityType: "category", entityId: row.id } })).toBe(1);
    const edited = { ...initial, title: "Beauty tools", sortOrder: 8 };
    await saveCategory(ops, { id: row.id, expected: initial, fields: edited }, key());
    await expectDomainError(saveCategory(ops, { id: row.id, expected: initial, fields: { ...initial, title: "Stale edit" } }, key()), "VERSION_CONFLICT");
    const hidden = { ...edited, isPublished: false };
    await saveCategory(ops, { id: row.id, expected: edited, fields: hidden }, key());
    expect((await listManagedCategories()).find((c) => c.id === row.id)?.isPublished).toBe(false);
    await saveCategory(ops, { id: row.id, expected: hidden, fields: edited }, key());
    expect(await db().auditEvent.count({ where: { entityType: "category", entityId: row.id } })).toBe(4);
  });

  it("prevents duplicate slugs, invalid hierarchies and hiding categories in use", async () => {
    const skincare = await db().category.findUniqueOrThrow({ where: { slug: "skincare" } });
    const snapshot = { title: skincare.title, slug: skincare.slug, parentId: skincare.parentId, sortOrder: skincare.sortOrder, isPublished: skincare.isPublished };
    await expectDomainError(saveCategory(ops, { id: skincare.id, expected: snapshot, fields: { ...snapshot, isPublished: false } }, key()), "ACTION_NOT_ALLOWED");
    await expectDomainError(saveCategory(ops, { id: null, expected: null, fields: fields("Duplicate", "skincare") }, key()), "VALIDATION_ERROR");
    const root = fields("Tools", "test-tools");
    await saveCategory(ops, { id: null, expected: null, fields: root }, key());
    const parent = await db().category.findUniqueOrThrow({ where: { slug: root.slug } });
    const child = fields("Brushes", "test-brushes", parent.id);
    await saveCategory(ops, { id: null, expected: null, fields: child }, key());
    const childRow = await db().category.findUniqueOrThrow({ where: { slug: child.slug } });
    await expectDomainError(saveCategory(ops, { id: parent.id, expected: root, fields: { ...root, isPublished: false } }, key()), "ACTION_NOT_ALLOWED");
    await expectDomainError(saveCategory(ops, { id: null, expected: null, fields: fields("Deep", "test-deep", childRow.id) }, key()), "VALIDATION_ERROR");
    await expectDomainError(saveCategory(ops, { id: parent.id, expected: root, fields: { ...root, parentId: parent.id } }, key()), "VALIDATION_ERROR");
    await saveCategory(ops, { id: childRow.id, expected: child, fields: { ...child, isPublished: false } }, key());
    await saveCategory(ops, { id: parent.id, expected: root, fields: { ...root, isPublished: false } }, key());
    await expectDomainError(saveCategory(ops, { id: childRow.id, expected: { ...child, isPublished: false }, fields: child }, key()), "ACTION_NOT_ALLOWED");
  });

  it("finds stock lots by product name or SKU regardless of case", async () => {
    const byName = await listStockLots({ search: "cLeAnSeR" });
    expect(byName.items.length).toBeGreaterThan(0);
    expect(byName.items.every((lot) => lot.productTitle.toLowerCase().includes("cleanser"))).toBe(true);
    const sku = byName.items[0]!.sku;
    expect((await listStockLots({ search: sku.toLowerCase() })).items.some((lot) => lot.sku === sku)).toBe(true);
  });
});
