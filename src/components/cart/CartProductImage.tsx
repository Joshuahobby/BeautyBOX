"use client";

import { useEffect, useState } from "react";
import { api } from "@/lib/api-client";
import { productImage } from "@/lib/product-imagery";
import type { PublicProduct } from "@/modules/catalog/catalog";
import type { CartLine } from "@/lib/types";
import { ProductMedia } from "@/components/commerce/ProductMedia";
import styles from "./CartExtras.module.css";

const productCache = new Map<string, PublicProduct>();

export function CartProductImage({ line }: { line: CartLine }) {
  const [fetched, setFetched] = useState<{
    slug: string;
    product: PublicProduct;
  } | null>(null);
  const unavailable = line.issues.includes("UNAVAILABLE");
  useEffect(() => {
    if (unavailable || productCache.has(line.productSlug)) return;
    const controller = new AbortController();
    void api<PublicProduct>(
      "/catalog/products/" + encodeURIComponent(line.productSlug),
      { signal: controller.signal },
    )
      .then((p) => {
        productCache.set(line.productSlug, p);
        if (!controller.signal.aborted) {
          setFetched({ slug: line.productSlug, product: p });
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [line.productSlug, unavailable]);
  const product =
    productCache.get(line.productSlug) ??
    (fetched?.slug === line.productSlug ? fetched.product : null);
  const shared = product ? productImage(product) : null;
  const variant = product?.variants.find((v) => v.id === line.variantId);
  return (
    <div className={styles.photo}>
      <ProductMedia
        url={variant?.imageUrl ?? shared?.url ?? null}
        alt={shared?.alt}
        title={line.title}
      />
      {shared?.illustrative && !variant?.imageUrl ? <p>Illustration</p> : null}
    </div>
  );
}
