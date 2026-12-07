"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { categoryFields, saveCategory } from "@/modules/catalog/categories-admin";
import { isDomainError } from "@/modules/shared/errors";
import { validateIdempotencyKey } from "@/modules/idempotency/idempotency";
import { staffPageAccess } from "@/server/staff-page";

export type CategoryActionState = { message: string; error: boolean } | null;

export async function saveCategoryAction(_previous: CategoryActionState, form: FormData): Promise<CategoryActionState> {
  const access = await staffPageAccess("catalog.write");
  if (access.kind !== "OK") return { message: "Your role cannot change categories.", error: true };
  try {
    const id = String(form.get("id") || "") || null;
    if (id && !z.uuid().safeParse(id).success) return { message: "Invalid category. Reload and try again.", error: true };
    let expected: unknown = null;
    if (id) {
      try { expected = JSON.parse(String(form.get("expected"))); } catch { return { message: "Reload before saving this category.", error: true }; }
    }
    const old = id ? categoryFields.safeParse(expected) : null;
    const sortOrder = String(form.get("sortOrder") ?? "");
    const parsed = categoryFields.safeParse({
      title: form.get("title"), slug: form.get("slug"),
      parentId: String(form.get("parentId") || "") || null,
      sortOrder: /^\d+$/.test(sortOrder) ? Number(sortOrder) : NaN,
      isPublished: form.get("isPublished") === "true",
    });
    if (!parsed.success || (id && !old?.success)) return { message: "Enter a name, a lowercase web address using letters, numbers and hyphens, and a sort order from 0 to 10000.", error: true };
    await saveCategory(access.staff, { id, expected: old?.success ? old.data : null, fields: parsed.data }, validateIdempotencyKey(String(form.get("key") || "")));
    revalidatePath("/staff/catalog");
    revalidatePath("/staff/catalog/categories");
    return { message: id ? "Category saved." : "Category created.", error: false };
  } catch (error) {
    return { message: isDomainError(error) ? error.message : "Could not save the category. Reload and check its current state before trying again.", error: true };
  }
}
