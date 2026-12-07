"use client";

import { useActionState, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import styles from "@/components/staff/Staff.module.css";
import { saveCategoryAction } from "./actions";
import type { CategoryFields } from "@/modules/catalog/categories-admin";

type Category = CategoryFields & { id: string; _count: { products: number; children: number } };

export function CategoryForm({ category, parents, actionKey }: { category?: Category; parents: { id: string; title: string }[]; actionKey: string }) {
  const [name, setName] = useState(category?.title ?? "");
  const [slug, setSlug] = useState(category?.slug ?? "");
  const [slugEdited, setSlugEdited] = useState(Boolean(category));
  const [parentId, setParentId] = useState(category?.parentId ?? "");
  const [sortOrder, setSortOrder] = useState(String(category?.sortOrder ?? 0));
  const [visibility, setVisibility] = useState(category?.isPublished ? "true" : "false");
  const [state, action, pending] = useActionState(async (previous: Awaited<ReturnType<typeof saveCategoryAction>>, form: FormData) => {
    const result = await saveCategoryAction(previous, form);
    if (!category && result && !result.error) {
      setName(""); setSlug(""); setSlugEdited(false); setParentId(""); setSortOrder("0"); setVisibility("false");
    }
    return result;
  }, null);
  const prefix = category?.id ?? "new";
  const expected = category && { title: category.title, slug: category.slug, parentId: category.parentId, sortOrder: category.sortOrder, isPublished: category.isPublished };
  return (
    <form action={action} onReset={(event) => event.preventDefault()} className={`${styles.formGrid} ${styles.fieldsetPanel}`}>
      <h2 className="section-title">{category ? category.title : "New category"}</h2>
      {category ? <p className="label-text muted">{category._count.products} products · {category._count.children} subcategories {category._count.products ? <Link href={`/staff/catalog?category=${category.id}`}>View products</Link> : null}</p> : null}
      <input type="hidden" name="id" value={category?.id ?? ""} />
      <input type="hidden" name="key" value={actionKey} />
      <input type="hidden" name="expected" value={expected ? JSON.stringify(expected) : ""} />
      <label htmlFor={`${prefix}-title`}>Name</label>
      <input className={styles.filterInput} id={`${prefix}-title`} name="title" value={name} onChange={(event) => {
        const value = event.target.value;
        setName(value);
        if (!slugEdited) setSlug(value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100).replace(/-+$/g, ""));
      }} required maxLength={100} />
      <label htmlFor={`${prefix}-slug`}>Web address</label>
      <input className={styles.filterInput} id={`${prefix}-slug`} name="slug" value={slug} onChange={(event) => { setSlugEdited(true); setSlug(event.target.value); }} required maxLength={100} pattern="[a-z0-9]+(-[a-z0-9]+)*" />
      <p className="label-text muted">Use lowercase letters, numbers and hyphens. Changing this address can break old links.</p>
      <label htmlFor={`${prefix}-parent`}>Parent category</label>
      <select className={styles.selectField} id={`${prefix}-parent`} name="parentId" value={parentId} onChange={(event) => setParentId(event.target.value)}>
        <option value="">None (top-level category)</option>
        {parents.filter((p) => p.id !== category?.id).map((parent) => <option key={parent.id} value={parent.id}>{parent.title}</option>)}
      </select>
      <label htmlFor={`${prefix}-order`}>Display order</label>
      <input className={styles.filterInput} id={`${prefix}-order`} name="sortOrder" type="number" min="0" max="10000" value={sortOrder} onChange={(event) => setSortOrder(event.target.value)} required />
      <label htmlFor={`${prefix}-visibility`}>Visibility</label>
      <select className={styles.selectField} id={`${prefix}-visibility`} name="isPublished" value={visibility} onChange={(event) => setVisibility(event.target.value)}>
        <option value="false">Hidden</option>
        <option value="true">Visible in shop</option>
      </select>
      {state ? <Notice tone={state.error ? "danger" : "success"} title={state.message} role={state.error ? "alert" : "status"} /> : null}
      <div><Button type="submit" busy={pending}>{category ? "Save category" : "Create category"}</Button></div>
    </form>
  );
}
