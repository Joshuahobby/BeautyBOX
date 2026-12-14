"use client";
import { useEffect, useRef } from "react";
import type { PublicProduct } from "@/modules/catalog/catalog";
import type { MarketItem } from "@/lib/marketplace";
import { productImage } from "@/lib/product-imagery";
import { publicPhoto, shareable } from "@/pwa/policy";
import {
  saveImage,
  savedImage,
  saveListing,
  type Product,
} from "@/pwa/storage";
import { useMobile } from "./context";
import { registerOptions } from "@/pwa/options";
import { savedLanguage } from "@/pwa/locale";

// A card already rendered by the shop can supply its public fields without an
// extra catalogue request. Only save viewed cards, never a hidden slider or page.
export function SaveProduct({
  product,
  item,
  detail = false,
}: {
  product?: PublicProduct;
  item?: MarketItem;
  detail?: boolean;
}) {
  const marker = useRef<HTMLSpanElement>(null);
  const { config, lang } = useMobile();
  useEffect(() => {
    const parent = marker.current?.parentElement;
    if (!parent || (!config.pwaBrowse && !config.pwaCart)) return;
    const record: Product | undefined = product
      ? {
          slug: product.slug,
          title: product.title,
          image: productImage(product)?.url ?? null,
          options: product.variants.map((v) => ({
            id: v.id,
            label: Object.values(v.attributes).join(" / "),
            price: v.priceRwf,
            available: v.isAvailable,
          })),
        }
      : item
        ? {
            slug: item.slug,
            title: item.name,
            image: item.img,
            options: item.variants.map((v) => ({
              id: v.id,
              label: v.label,
              price: v.priceRwf,
              available: v.available,
            })),
          }
        : undefined;
    if (!record) return;
    const release = registerOptions(record);
    // Wait for the saved locale before writing the first hydrated product.
    if (!config.pwaBrowse || lang !== savedLanguage()) return release;
    let cancelled = false;
    const observed = Date.now();
    async function save(p: Product) {
      const img = parent?.querySelector("img");
      const source = img?.currentSrc || p.image;
      const url = source ? new URL(source, location.origin) : null;
      const image =
        url && publicPhoto(url, location.origin, config.mediaBase)
          ? url.href
          : null;
      await saveListing({ ...p, image }, lang, observed);
      // The first page may finish loading images before its new worker controls it.
      if (!image || cancelled || (await savedImage(image))) return;
      if (url?.origin !== location.origin) {
        const registration = await navigator.serviceWorker?.ready;
        if (!cancelled)
          registration?.active?.postMessage({
            type: "BB_VIEWED_PHOTO",
            url: image,
          });
        return;
      }
      const result = await fetch(image, {
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        cache: "force-cache",
      });
      if (
        !cancelled &&
        shareable(result) &&
        /^image\/(webp|jpeg|png|avif)/.test(
          result.headers.get("content-type") ?? "",
        )
      ) {
        await saveImage(image, await result.blob());
      }
    }
    if (detail) {
      void save(record).catch(() => {});
      return () => {
        cancelled = true;
        release();
      };
    }
    if (typeof IntersectionObserver === "undefined") return release;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void save(record).catch(() => {});
    });
    observer.observe(parent);
    return () => {
      cancelled = true;
      observer.disconnect();
      release();
    };
  }, [config, lang, product, item, detail]);
  return config.pwaBrowse || config.pwaCart ? (
    <span hidden ref={marker} />
  ) : null;
}
