import type { Product, Line } from "./storage";

// Ephemeral display fields for an offline tap on a currently mounted product.
const variants = new Map<string, Set<Line>>();
export function registerOptions(product: Product) {
  const lines = product.options.map((v) => ({
    id: v.id,
    slug: product.slug,
    title: product.title,
    label: v.label,
    price: v.price,
    quantity: 0,
  }));
  for (const line of lines) {
    const set = variants.get(line.id) ?? new Set<Line>();
    set.add(line);
    variants.set(line.id, set);
  }
  return () => {
    for (const line of lines) {
      const set = variants.get(line.id);
      set?.delete(line);
      if (!set?.size) variants.delete(line.id);
    }
  };
}
export function displayedOption(id: string) {
  return variants.get(id)?.values().next().value;
}
