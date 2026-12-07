import { randomUUID } from "node:crypto";
import Link from "next/link";
import { Notice } from "@/components/ui/Notice";
import { staffPageAccess } from "@/server/staff-page";
import { listManagedCategories } from "@/modules/catalog/categories-admin";
import { CategoryForm } from "./CategoryForm";
import styles from "@/components/staff/Staff.module.css";

export const dynamic = "force-dynamic";

export default async function CategoriesPage() {
  const access = await staffPageAccess("catalog.write");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role cannot manage categories." />;
  const categories = await listManagedCategories();
  const parents = categories.filter((category) => !category.parentId);
  return <div className={styles.stack}>
    <Link href="/staff/catalog">← Back to catalog</Link>
    <div><h1 className="page-title">Categories</h1><p>Organize products into categories and subcategories. A category appears in the shop only when it is visible and contains a published product.</p><p>To hide a category, first move its products and hide or move any visible subcategories. Hidden categories are kept for history and can be shown again.</p></div>
    <CategoryForm actionKey={`web-${randomUUID()}`} parents={parents} />
    {categories.map((category) => <details key={`${category.id}-${JSON.stringify(category)}`} className={styles.fieldsetPanel}>
      <summary>{category.title} · {category.isPublished ? "Visible" : "Hidden"} · {category._count.products} products</summary>
      <CategoryForm category={category} actionKey={`web-${randomUUID()}`} parents={parents} />
    </details>)}
  </div>;
}
