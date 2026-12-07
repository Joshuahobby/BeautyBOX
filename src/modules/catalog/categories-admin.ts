import "server-only";
import { z } from "zod";
import { db, transaction } from "@/server/db";
import { audit } from "@/modules/audit/audit";
import { claimIdempotencyKey, completeIdempotencyKey, requestHash } from "@/modules/idempotency/idempotency";
import { DomainError, notFound } from "@/modules/shared/errors";
import type { StaffIdentity } from "@/modules/staff/identity";

export const categoryFields = z.object({
  title: z.string().trim().min(1).max(100),
  slug: z.string().trim().min(1).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  parentId: z.uuid().nullable(),
  sortOrder: z.number().int().min(0).max(10000),
  isPublished: z.boolean(),
}).strict();
export type CategoryFields = z.infer<typeof categoryFields>;

export async function listManagedCategories() {
  return db().category.findMany({
    orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
    select: { id: true, title: true, slug: true, parentId: true, sortOrder: true, isPublished: true, _count: { select: { products: true, children: true } } },
  });
}

export async function saveCategory(staff: StaffIdentity, input: { id: string | null; expected: CategoryFields | null; fields: CategoryFields }, key: string) {
  const fields = categoryFields.parse(input.fields);
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, { scope: `staff:${staff.staffId}:category-save`, key, requestHash: requestHash("saveCategory", input) });
    if (claim.kind === "REPLAY") return;
    // Serialize tree edits, then lock categories to coordinate with product assignment.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(731008421)`;
    await tx.$queryRaw`SELECT id FROM commerce.categories ORDER BY id FOR UPDATE`;
    const current = input.id ? await tx.category.findUnique({ where: { id: input.id }, include: { _count: { select: { products: true, children: true } } } }) : null;
    if (input.id && !current) throw notFound();
    if (current && (!input.expected || Object.keys(fields).some((key) => current[key as keyof CategoryFields] !== input.expected![key as keyof CategoryFields]))) {
      throw new DomainError("VERSION_CONFLICT", "This category changed. Reload to see the latest version before saving.");
    }
    const duplicate = await tx.category.findUnique({ where: { slug: fields.slug } });
    if (duplicate && duplicate.id !== input.id) throw new DomainError("VALIDATION_ERROR", "That web address is already used by another category.");
    if (fields.parentId) {
      const parent = await tx.category.findUnique({ where: { id: fields.parentId } });
      if (!parent || parent.id === input.id || parent.parentId) throw new DomainError("VALIDATION_ERROR", "Choose a top-level category as the parent.");
      if (current?._count.children) throw new DomainError("ACTION_NOT_ALLOWED", "Move this category's subcategories first.");
      if (fields.isPublished && !parent.isPublished) throw new DomainError("ACTION_NOT_ALLOWED", "Show the parent category before showing this subcategory.");
    }
    if (!fields.isPublished && current?.isPublished) {
      if (current._count.products) throw new DomainError("ACTION_NOT_ALLOWED", "Move this category's products to another category before hiding it.");
      if (await tx.category.count({ where: { parentId: current.id, isPublished: true } })) throw new DomainError("ACTION_NOT_ALLOWED", "Hide or move the visible subcategories first.");
    }
    const row = current
      ? await tx.category.update({ where: { id: current.id }, data: fields })
      : await tx.category.create({ data: fields });
    await audit(tx, { actor: { type: "STAFF", id: staff.staffId }, entityType: "category", entityId: row.id, action: current ? "CATEGORY_UPDATED" : "CATEGORY_CREATED", before: current ? { title: current.title, slug: current.slug, parentId: current.parentId, sortOrder: current.sortOrder, isPublished: current.isPublished } : undefined, after: fields });
    await completeIdempotencyKey(tx, claim.recordId, { resourceType: "category", resourceId: row.id, responseStatus: current ? 200 : 201 });
  });
}
