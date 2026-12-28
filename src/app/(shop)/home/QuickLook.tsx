"use client";

import Link from "next/link";
import { Dialog } from "radix-ui";
import { ScanEye, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api-client";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
import { rwf, type MarketItem } from "@/lib/marketplace";
import type { PublicProduct } from "@/modules/catalog/catalog";
import { useCartAdd } from "./cart";
import styles from "./home.module.css";

export function QuickLook({
  item,
  featured = false,
}: {
  item: MarketItem;
  featured?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className={featured ? styles.promoBtn : styles.quickTrigger}
          aria-label={`Quick look at ${item.name}`}
        >
          <ScanEye size={18} aria-hidden="true" /> Quick look
        </button>
      </Dialog.Trigger>
      {open && <LookDetails item={item} close={() => setOpen(false)} />}
    </Dialog.Root>
  );
}

function LookDetails({ item, close }: { item: MarketItem; close: () => void }) {
  const [product, setProduct] = useState<PublicProduct | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [choice, setChoice] = useState("");
  const photoRef = useRef<HTMLImageElement>(null);
  const { add, action, busy, error } = useCartAdd();
  useEffect(() => {
    const request = new AbortController();
    void api<PublicProduct>(
      "/catalog/products/" + encodeURIComponent(item.slug),
      { signal: request.signal },
    )
      .then((data) => {
        if (!request.signal.aborted) setProduct(data);
      })
      .catch(() => {
        if (!request.signal.aborted) setLoadFailed(true);
      });
    return () => request.abort();
  }, [item.slug]);

  const variants = product?.variants ?? [];
  const variant =
    variants.length === 1 ? variants[0] : variants.find((v) => v.id === choice);
  const photo = variant?.imageUrl ?? item.img;
  const available = variants.filter((v) => v.isAvailable);
  const startingPrice = Math.min(...available.map((v) => v.priceRwf));
  const price = variant?.priceRwf ?? startingPrice;
  return (
    <Dialog.Portal>
      <Dialog.Overlay className={styles.lookBackdrop} />
      <Dialog.Content
        className={styles.lookPanel}
        aria-modal="true"
        aria-describedby={undefined}
      >
        <div className={styles.lookHead}>
          <span>{item.brand}</span>
          <Dialog.Close asChild>
            <button type="button" aria-label="Close quick look">
              <X size={20} aria-hidden="true" />
            </button>
          </Dialog.Close>
        </div>
        <div className={styles.lookLayout}>
          {photo && (
            <img
              ref={photoRef}
              className={styles.lookPhoto}
              src={photo}
              alt={item.name}
              width={280}
              height={300}
            />
          )}
          <div className={styles.lookCopy}>
            <Dialog.Title>{item.name}</Dialog.Title>
            {item.size && <span>{item.size}</span>}
            {product ? (
              <>
                {product.description && <p>{product.description}</p>}
                {Number.isFinite(price) && (
                  <strong>
                    {!variant &&
                      available.some((v) => v.priceRwf !== startingPrice) &&
                      "From "}
                    {rwf(price)}
                  </strong>
                )}
                {variants.length > 1 && (
                  <label>
                    {product.optionLabel || "Option"}
                    <select
                      value={choice}
                      disabled={busy}
                      onChange={(e) => setChoice(e.target.value)}
                    >
                      <option value="">Choose an option</option>
                      {variants.map((v) => (
                        <option
                          key={v.id}
                          value={v.id}
                          disabled={!v.isAvailable}
                        >
                          {Object.values(v.attributes).join(" / ") || v.sku}
                          {!v.isAvailable && " (out of stock)"}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  type="button"
                  className={styles.lookAdd}
                  disabled={!variant?.isAvailable || busy}
                  onClick={async (event) => {
                    const button = event.currentTarget;
                    const originRect = pickVisibleOriginRect(
                      photoRef.current,
                      button,
                    );
                    if (
                      variant &&
                      (await add([variant.id], item.name, [
                        {
                          title: item.name, originEl:photoRef.current, detail:Object.values(variant.attributes).join(" / "), swatchHex:item.variants.find(v=>v.id===variant.id)?.hex,
                          imageUrl: photo ?? null,
                          originRect,
                        },
                      ],button)) &&
                      button.isConnected
                    )
                      close();
                  }}
                >
                  {!available.length
                      ? "Out of stock"
                      : action(variant ? [variant.id] : [],"Add to cart")}
                </button>
                {error && <p role="alert">{error}</p>}
              </>
            ) : (
              <p role="status">
                {loadFailed
                  ? "Open the product page to check options and availability."
                  : "Loading product details…"}
              </p>
            )}
            <Link href={item.href} className={styles.lookLink}>
              View product details <span aria-hidden="true">↗</span>
            </Link>
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
