"use client";

import Link from "next/link";
import { responsiveImage } from "@/lib/responsive-image";
import { productSizes } from "./image-sizes";
import { SaveProduct } from "@/components/pwa/SaveProduct";
import { useId, useRef, useState } from "react";
import {
  badgeOf,
  offerPct,
  offerPrice,
  rwf,
  type CampaignState,
  type MarketItem,
} from "@/lib/marketplace";
import theme from "@/components/market/theme.module.css";
import { QuickLook } from "./QuickLook";
import { useCartAdd } from "./cart";
import { pickVisibleOriginRect } from "@/lib/bag-drop";
import styles from "./home.module.css";

/** A dot of a given colour. SVG presentation attributes are not inline styles, so dynamic
 * colours stay within the production CSP. */
export function Dot({
  hex,
  size,
  ring,
}: {
  hex: string;
  size: number;
  ring: "selected" | "plain" | "soft";
}) {
  const r = size / 2;
  return (
    <svg
      aria-hidden="true"
      width={size + 4}
      height={size + 4}
      viewBox={`0 0 ${size + 4} ${size + 4}`}
    >
      {ring === "selected" ? (
        <circle
          cx={r + 2}
          cy={r + 2}
          r={r + 1.5}
          fill="none"
          stroke="#24121A"
          strokeWidth="2"
        />
      ) : (
        <circle
          cx={r + 2}
          cy={r + 2}
          r={r + 0.5}
          fill="none"
          stroke={ring === "soft" ? "rgba(36,18,26,0.15)" : "#CDB9C0"}
          strokeWidth="1"
        />
      )}
      <circle
        cx={r + 2}
        cy={r + 2}
        r={ring === "selected" ? r - 1.5 : r}
        fill={hex}
      />
    </svg>
  );
}

/** The design's product card: tint, badges, offer price, inline shade picker and an in-cart
 * quantity stepper. */
export function ProductTile({
  item,
  state,
  hideBadge = false,
  eager = false,
  preview = false,
  quickLook = false,
}: {
  item: MarketItem;
  state: CampaignState;
  hideBadge?: boolean;
  eager?: boolean;
  preview?: boolean;
  quickLook?: boolean;
}) {
  const { add, action, set, qty, busy, error } = useCartAdd();
  const pickerId = useId();
  const chooser = useRef<HTMLButtonElement>(null);
  const mediaRef = useRef<HTMLDivElement>(null);
  const [pick, setPick] = useState<number | null>(null);
  const pct = offerPct(state, item);
  const now = offerPrice(state, item);
  const badge = hideBadge && !item.isNew ? null : badgeOf(item);
  const shades = item.shaded ? item.variants.filter((v) => v.shade) : [];
  const single =
    !item.shaded && item.variants.length === 1 ? item.variants[0]! : null;
  const q = single && !preview ? qty(single.id) : 0;
  const inCart = (preview ? [] : shades)
    .map((v) => (qty(v.id) ? `${v.shade} ×${qty(v.id)}` : ""))
    .filter(Boolean);
  const hasAvailableShade = shades.some((v) => v.available);
  const picked = pick !== null ? shades[pick] : null;

  function openPicker(index: number) {
    if (index < 0) return;
    setPick(index);
    requestAnimationFrame(() =>
      document
        .getElementById(pickerId)
        ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
        ?.focus(),
    );
  }

  function closePicker() {
    setPick(null);
    requestAnimationFrame(() => chooser.current?.focus());
  }

  let button: React.ReactNode = null;
  if (item.shaded) {
    if (picked) {
      const text = action([picked.id],"Add " + picked.shade + " to cart");
      button = (
        <button
          type="button"
          className={styles.cardBtn + " " + styles.cardBtnFill}
          aria-label={text + ": " + item.name}
          disabled={preview || busy || !picked.available}
          onClick={async (event) => {
            const originRect = pickVisibleOriginRect(
              mediaRef.current?.querySelector("img"),
              mediaRef.current,
              event.currentTarget,
            );
            if (
              await add([picked.id], item.name + ", " + picked.shade, [
                {
                  title: item.name, originEl:mediaRef.current?.querySelector("img"), detail:picked.shade, swatchHex:picked.hex,
                  imageUrl: item.img ?? null,
                  originRect,
                },
              ],event.currentTarget)
            )
              closePicker();
          }}
        >
          {text}
        </button>
      );
    } else {
      button = (
        <button
          type="button"
          className={styles.cardBtn}
          aria-label={
            (!hasAvailableShade
              ? "Out of stock"
              : inCart.length
                ? "Add another shade"
                : "Choose shade") +
            ": " +
            item.name
          }
          ref={chooser}
          disabled={!hasAvailableShade}
          onClick={() => openPicker(shades.findIndex((v) => v.available))}
        >
          {!hasAvailableShade
            ? "Out of stock"
            : inCart.length
              ? "Add another shade"
              : "Choose shade"}
        </button>
      );
    }
  } else if (!single) {
    button = (
      <Link
        href={item.href}
        className={styles.cardBtn}
        aria-label={item.chooseLabel + ": " + item.name}
      >
        {item.chooseLabel}
      </Link>
    );
  } else if (q === 0) {
    button = (
      <button
        type="button"
        className={styles.cardBtn}
        aria-label={action([single.id],"Add to cart")+": " + item.name}
        disabled={preview || busy || !single.available}
        onClick={(event) => {
          const originRect = pickVisibleOriginRect(
            mediaRef.current?.querySelector("img"),
            mediaRef.current,
            event.currentTarget,
          );
          void add([single.id], item.name, [
            { title: item.name, originEl:mediaRef.current?.querySelector("img"), imageUrl: item.img ?? null, originRect },
          ],event.currentTarget);
        }}
      >
        {action([single.id],"Add to cart")}
      </button>
    );
  }

  return (
    <article className={styles.card}>
      {!preview ? <SaveProduct item={item} /> : null}
      <div ref={mediaRef} className={styles.cardMedia + " " + theme[item.tint]}>
        {item.img ? (
          <Link href={item.href} aria-label={item.name} tabIndex={-1}>
            <img
              src={item.img}
              alt={item.name}
              width={300}
              height={300}
              {...responsiveImage(item.img, productSizes)}
              loading={eager ? "eager" : "lazy"}
            />
          </Link>
        ) : (
          <span className={styles.cardNoPhoto}>No photo available</span>
        )}
        {badge ? (
          <span className={styles.badge + " " + styles["badge_" + badge.kind]}>
            {badge.text}
          </span>
        ) : null}
        {pct ? (
          <span className={styles.saleTag + " " + styles.saleBL}>
            {"−" + pct + "%"}
          </span>
        ) : null}
        {item.low ? <span className={styles.low}>Only a few left</span> : null}
        {quickLook && <QuickLook item={item} />}
      </div>
      <div className={styles.cardBody}>
        <span
          className={styles.meta}
          title={item.brand + " · " + item.deptLabel}
        >
          {item.brand} · {item.deptLabel}
        </span>
        <h3 className={styles.cardName}>
          <Link href={item.href}>{item.name}</Link>
        </h3>
        <div className={styles.sizeRow}>
          {item.shaded ? (
            <span className={styles.swatches}>
              {shades.slice(0, 4).map((v, i) => (
                <button
                  key={v.id}
                  type="button"
                  className={styles.swatch}
                  aria-label={"Choose " + v.shade + " for " + item.name}
                  disabled={!v.available}
                  onClick={() => openPicker(i)}
                >
                  <Dot
                    hex={v.hex ?? "#ccc"}
                    size={14}
                    ring={pick === i ? "selected" : "soft"}
                  />
                </button>
              ))}
              <span className={styles.shadeCount}>{shades.length} shades</span>
            </span>
          ) : (
            <span className={styles.size}>{item.size}</span>
          )}
        </div>
        <span className={styles.priceBox}>
          <span className={styles.price + (pct ? " " + styles.red : "")}>
            {rwf(now)}
          </span>
          {pct ? (
            <>
              <span className={styles.srOnly}>Regular price</span>
              <s>{rwf(item.price)}</s>
            </>
          ) : null}
        </span>
        {inCart.length ? (
          <span className={styles.inCart}>✓ In cart: {inCart.join(", ")}</span>
        ) : null}
        {picked ? (
          <div
            id={pickerId}
            role="group"
            aria-label={"Shades of " + item.name}
            className={styles.picker}
            onKeyDown={(event) => {
              if (event.key === "Escape") closePicker();
            }}
          >
            <div className={styles.pickerHead}>
              <span>
                Shade: <span>{picked.shade}</span>
              </span>
              <button
                type="button"
                aria-label="Close shade picker"
                className={styles.pickerClose}
                onClick={closePicker}
              >
                ×
              </button>
            </div>
            <div className={styles.pickerDots}>
              {shades.map((v, i) => (
                <button
                  key={v.id}
                  type="button"
                  className={styles.pickDot}
                  aria-label={v.shade + (v.available ? "" : " (out of stock)")}
                  aria-pressed={i === pick}
                  disabled={!v.available}
                  onClick={() => setPick(i)}
                >
                  <Dot
                    hex={v.hex ?? "#ccc"}
                    size={24}
                    ring={i === pick ? "selected" : "plain"}
                  />
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {button}
        {single && q > 0 ? (
          <div
            role="group"
            aria-label={"Quantity of " + item.name}
            className={styles.qty}
          >
            <button
              type="button"
              aria-label={
                q === 1
                  ? "Remove " + item.name + " from cart"
                  : "Remove one " + item.name
              }
              disabled={busy}
              onClick={() => void set(single.id, q - 1, item.name)}
            >
              −
            </button>
            <span aria-live="polite">{action([single.id],q+" in cart")}</span>
            <button
              type="button"
              aria-label={"Add one more " + item.name}
              disabled={busy}
              onClick={(event) => {
                const originRect = pickVisibleOriginRect(
                  mediaRef.current?.querySelector("img"),
                  mediaRef.current,
                  event.currentTarget,
                );
                void add([single.id], item.name, [{
                  title: item.name, originEl:mediaRef.current?.querySelector("img"),
                  imageUrl: item.img ?? null,
                  originRect,
                }],event.currentTarget);
              }}
            >
              +
            </button>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className={styles.cardError}>
            {error}
          </p>
        ) : null}
      </div>
    </article>
  );
}
