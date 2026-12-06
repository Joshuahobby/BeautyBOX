export type StaffCategory = {
  id: string;
  slug: string;
  title: string;
  parentId: string | null;
  isPublished: boolean;
};

/**
 * Categories as select options: each top-level category followed by its children, labelled
 * "Parent › Child" (leading spaces in an option are not shown, so indentation cannot be
 * used), and marked when the category is hidden in the shop.
 */
export function categoryOptions(
  categories: StaffCategory[],
): { id: string; label: string }[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const label = (c: StaffCategory) => {
    const parent = c.parentId ? byId.get(c.parentId) : undefined;
    const name = parent ? `${parent.title} › ${c.title}` : c.title;
    return c.isPublished ? name : `${name} (hidden in shop)`;
  };
  const roots = categories.filter((c) => !c.parentId || !byId.has(c.parentId));
  const ordered = roots.flatMap((root) => [
    root,
    ...categories.filter((c) => c.parentId === root.id),
  ]);
  // Deeper levels, if any, follow in their stored order.
  const placed = new Set(ordered.map((c) => c.id));
  for (const c of categories) if (!placed.has(c.id)) ordered.push(c);
  return ordered.map((c) => ({ id: c.id, label: label(c) }));
}
