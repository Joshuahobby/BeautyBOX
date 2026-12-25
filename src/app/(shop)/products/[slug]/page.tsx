import type { Metadata } from "next";
import Link from "next/link";
import { SaveProduct } from "@/components/pwa/SaveProduct";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { messages } from "@/messages";
import {
  getProductBySlug,
  listProducts,
  type PublicProduct,
} from "@/modules/catalog/catalog";
import { listProductReviews } from "@/modules/reviews/public";
import { currentSettings } from "@/modules/settings/settings";
import { ProductExperience } from "./ProductExperience";
import styles from "./product.module.css";

type Params = Promise<{ slug: string }>;
type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata({
  params,
}: {
  params: Params;
}): Promise<Metadata> {
  const product = await getProductBySlug((await params).slug);
  return { title: product?.title ?? messages.errors.notFoundTitle };
}

async function loadRelatedProducts(
  product: PublicProduct,
): Promise<PublicProduct[]> {
  const inCategory = await listProducts({
    category: product.categorySlug,
    availableOnly: true,
    limit: 9,
  });
  const items = inCategory.items.filter((item) => item.id !== product.id);
  if (items.length >= 8) return items.slice(0, 8);

  const fallback = await listProducts({ availableOnly: true, limit: 17 });
  for (const candidate of fallback.items) {
    if (
      candidate.id !== product.id &&
      !items.some((x) => x.id === candidate.id)
    ) {
      items.push(candidate);
      if (items.length >= 8) break;
    }
  }
  return items.slice(0, 8);
}

// U03 / U03V / U04. Drafts and archived products 404 (CAT-01). No reviews, urgency or
// fabricated claims; description is the reviewed text stored for the product.
export default async function ProductPage({
  params,
  searchParams,
}: {
  params: Params;
  searchParams: SearchParams;
}) {
  const product = await getProductBySlug((await params).slug);
  if (!product) notFound();
  // `?option=<variantId>` opens the exact option a Neza card recommended. The product,
  // price and stock are read now; an option that is gone or sold out is explained.
  const requestedOption = (await searchParams).option;
  const linkedOptionId =
    typeof requestedOption === "string" && requestedOption.length <= 64
      ? requestedOption
      : null;

  const [related, settings] = await Promise.all([
    loadRelatedProducts(product),
    currentSettings().catch(() => null),
  ]);
  // M4b (DR-204). A list that cannot be read never breaks the page: the reviews say so and offer to try again.
  const reviews = settings?.reviewsEnabled
    ? { first: await listProductReviews(product.slug).catch(() => null) }
    : null;
  const available = product.variants.some((v) => v.isAvailable);

  return (
    <div className="container page">
      <SaveProduct product={product} detail />
      <div className={styles.breadcrumbRow}>
        <nav
          aria-label={messages.product.breadcrumb}
          className={styles.breadcrumb}
        >
          <ol>
            <li>
              <Link href="/shop" className={styles.breadcrumbBack}>
                <ArrowLeft size={15} aria-hidden="true" />
                <span>{messages.nav.shopAll}</span>
              </Link>
            </li>
            <li>
              <Link
                href={
                  "/shop?category=" + encodeURIComponent(product.categorySlug)
                }
              >
                {product.categoryTitle}
              </Link>
            </li>
            <li aria-current="page" className={styles.breadcrumbCurrent}>
              {product.title}
            </li>
          </ol>
        </nav>
        <span
          className={
            styles.stockPill +
            " " +
            (available ? styles.stockPillAvailable : styles.stockPillOut)
          }
        >
          {available ? "In Kigali stock" : messages.product.outOfStock}
        </span>
      </div>
      <ProductExperience
        key={linkedOptionId ?? ""}
        product={product}
        linkedOptionId={linkedOptionId}
        related={related}
        reviews={reviews}
        deliveryPromise={settings?.deliveryPromise ?? null}
      />
    </div>
  );
}
