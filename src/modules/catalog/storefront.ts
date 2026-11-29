import "server-only";
import { cache } from "react";
import { productImage } from "@/lib/product-imagery";
import {
  listCategories,
  listProducts,
  type PublicCategory,
  type PublicProduct,
} from "./catalog";

// One read of the stocked shelf per request, shared by the shop header (menus) and the
// homepage. React's cache() deduplicates the call within a single server render.

export type MenuLink = { label: string; href: string };

export type MenuFeature = {
  title: string;
  href: string;
  priceRwf: number;
  fromPrice: boolean;
  imageUrl: string | null;
  imageAlt: string;
};

export type MenuDepartment = {
  id: string;
  slug: string;
  title: string;
  shortTitle: string;
  href: string;
  types: MenuLink[];
  brands: MenuLink[];
  picks: MenuLink[];
  feature: MenuFeature | null;
};

export type StorefrontMenu = { departments: MenuDepartment[] };

const SHORT_TITLES: Record<string, string> = {
  "braiding-hair-wigs": "Braids & Wigs",
  "tools-accessories": "Tools",
};

export const loadStorefront = cache(async () => {
  const [categories, catalogue] = await Promise.all([
    listCategories(),
    listProducts({
      availableOnly: true,
      standardDeliveryOnly: true,
      limit: 100,
      sort: "NEWEST",
    }),
  ]);
  return { categories, products: catalogue.items };
});

function inDepartment(
  product: PublicProduct,
  department: PublicCategory,
  categories: PublicCategory[],
) {
  if (product.categorySlug === department.slug) return true;
  const child = categories.find((c) => c.slug === product.categorySlug);
  return child?.parentId === department.id;
}

/** Only stocked departments appear; types, brands and the featured product come from
 * the products actually on the shelf. No product counts are shown (design decision). */
export function buildMenu(
  categories: PublicCategory[],
  products: PublicProduct[],
): StorefrontMenu {
  const departments = categories
    .filter((c) => !c.parentId)
    .map((department) => ({
      department,
      items: products.filter((p) => inDepartment(p, department, categories)),
    }))
    .filter(({ items }) => items.length > 0)
    .map(({ department, items }): MenuDepartment => {
      const base = "/shop?category=" + encodeURIComponent(department.slug);
      const types = categories
        .filter(
          (c) =>
            c.parentId === department.id &&
            items.some((p) => p.categorySlug === c.slug),
        )
        .map((c) => ({
          label: c.title,
          href: "/shop?category=" + encodeURIComponent(c.slug),
        }));
      const brands = [...new Set(items.map((p) => p.brand).filter(Boolean))]
        .sort((a, b) => a.localeCompare(b))
        .slice(0, 6)
        .map((brand) => ({
          label: brand,
          href: base + "&brand=" + encodeURIComponent(brand),
        }));
      const cheap = items.some((p) =>
        p.variants.some((v) => v.isAvailable && v.priceRwf <= 10000),
      );
      const picks: MenuLink[] = [
        { label: "Newest first", href: base + "&sort=NEWEST" },
        { label: "Price: low to high", href: base + "&sort=PRICE_ASC" },
        ...(cheap
          ? [{ label: "Under RWF 10,000", href: base + "&maxPriceRwf=10000" }]
          : []),
      ];
      const featured =
        items.find((p) => productImage(p)) ?? items[0] ?? null;
      let feature: MenuFeature | null = null;
      if (featured) {
        const prices = featured.variants.map((v) => v.priceRwf);
        const image = productImage(featured);
        feature = {
          title: featured.title,
          href: "/products/" + featured.slug,
          priceRwf: Math.min(...prices),
          fromPrice: new Set(prices).size > 1,
          imageUrl: image?.url ?? null,
          imageAlt: image?.alt ?? "",
        };
      }
      return {
        id: department.id,
        slug: department.slug,
        title: department.title,
        shortTitle: SHORT_TITLES[department.slug] ?? department.title,
        href: base,
        types,
        brands,
        picks,
        feature,
      };
    });
  return { departments };
}
