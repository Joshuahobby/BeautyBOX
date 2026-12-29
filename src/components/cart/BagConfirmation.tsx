"use client";

import { useEffect, useRef, useState } from "react";
import { ShoppingBag, X } from "lucide-react";
import { useMobile } from "@/components/pwa/context";
import type { BagDropItem, BagDropPayload } from "@/lib/bag-drop";
import { formatRwf } from "@/modules/shared/money";
import { useCart } from "./CartProvider";
import { BAG_TIMING } from "./bag-drop-state";
import styles from "./BagDropOverlay.module.css";

export function BagThumbnail({ item }: { item: BagDropItem }) {
  const [failed, setFailed] = useState(false);
  return (
    <>
      {item.imageUrl && !failed ? (
        <img
          className={styles.dropImg}
          src={item.imageUrl}
          width={64}
          height={64}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
        />
      ) : (
        <span className={styles.fallbackCard}>
          <ShoppingBag size={24} strokeWidth={1.8} />
        </span>
      )}
      {item.swatchHex && /^#[0-9a-f]{6}$/i.test(item.swatchHex) ? (
        <svg
          className={styles.swatch}
          width="20"
          height="20"
          aria-hidden="true"
        >
          <circle
            cx="10"
            cy="10"
            r="8"
            fill={item.swatchHex}
            stroke="white"
            strokeWidth="2"
          />
        </svg>
      ) : null}
    </>
  );
}

// Only the most recent action is reversible. Never combine undo snapshots
// across drops, even when the decorative +N badge counts a whole burst.
export function BagConfirmation({
  payload,
  keyboardTrigger,
  dismiss,
  open,
}: {
  payload: BagDropPayload;
  keyboardTrigger: { current: EventTarget | null };
  dismiss: () => void;
  open: () => void;
}) {
  const { cart, count, pending, undoBag } = useCart();
  const { t } = useMobile();
  const [undo, setUndo] = useState<"ready" | "saving" | "done" | "failed">(
    "ready",
  );
  const [hover, setHover] = useState(false);
  const [focused, setFocused] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLButtonElement>(null);
  const item = payload.items[0]!;
  const offline = pending || payload.pending;
  const changed = undo === "done" || undo === "failed";

  useEffect(() => {
    const trigger = payload.triggerEl;
    if (!trigger || keyboardTrigger.current !== trigger) return;
    if (document.activeElement !== trigger && document.activeElement !== document.body) return;
    const action = panel.current?.querySelector<HTMLButtonElement>("[data-bag-undo]") ?? view.current;
    action?.focus({ preventScroll: true });
  }, [keyboardTrigger, payload]);

  useEffect(() => {
    if (hover || focused || undo === "saving") return;
    const timeout = window.setTimeout(dismiss, BAG_TIMING.confirmationMs);
    return () => window.clearTimeout(timeout);
  }, [dismiss, hover, focused, undo]);

  function close() {
    if (panel.current?.contains(document.activeElement)) {
      const trigger = payload.triggerEl;
      if (trigger instanceof HTMLElement && trigger.isConnected)
        trigger.focus({ preventScroll: true });
    }
    dismiss();
  }

  async function restore() {
    if (!payload.undo || undo !== "ready") return;
    setUndo("saving");
    const ok = await undoBag(payload.undo).catch(() => false);
    if (
      panel.current?.contains(document.activeElement) &&
      document.activeElement?.hasAttribute("data-bag-undo")
    ) {
      view.current?.focus({ preventScroll: true });
    }
    setUndo(ok ? "done" : "failed");
  }

  const heading =
    undo === "done"
      ? t("Addition undone", "Ajout annulé")
      : undo === "failed"
        ? t(
            "Couldn’t undo. Check your cart.",
            "Annulation impossible. Vérifiez le panier.",
          )
        : offline
          ? t(
              "Saved offline · awaiting sync",
              "Enregistré hors ligne · en attente",
            )
          : t("Added to your cart", "Ajouté au panier");
  return (
    <div
      className={styles.confirmation}
      data-bag-confirmation=""
      ref={panel}
      role="group"
      aria-label={heading}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setFocused(false);
      }}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") setHover(true);
      }}
      onPointerLeave={() => setHover(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          close();
        }
      }}
    >
      <div className={styles.thumb} aria-hidden="true">
        <BagThumbnail item={item} />
      </div>
      <div className={styles.summary}>
        <strong role={changed ? "status" : undefined}>{heading}</strong>
        <span className={styles.product}>
          {item.title}
          {item.detail ? " · " + item.detail : ""}
          {(item.quantity ??
            (payload.items.length === 1 ? payload.addedCount : 1)) > 1
            ? " \u00d7 " + (item.quantity ?? payload.addedCount)
            : ""}
          {payload.items.length > 1
            ? " +" + (payload.addedCount - (item.quantity ?? 1))
            : ""}
        </span>
      </div>
      <button
        className={styles.dismiss}
        type="button"
        onClick={close}
        data-bag-dismiss=""
        aria-label={t("Dismiss confirmation", "Fermer la confirmation")}
      >
        <X size={18} />
      </button>
      {payload.failedTitles?.length && !changed ? (
        <span className={styles.notice}>
          {t("Not added", "Non ajouté")} · {payload.failedTitles.join(", ")}
        </span>
      ) : null}
      {!offline && !changed && (payload.bundleSavingRwf ?? 0) > 0 ? (
        <strong className={styles.saving}>
          {payload.bundleName || t("Bundle", "Lot")} ·{" "}
          {t("Saved", "Économie de")} {formatRwf(payload.bundleSavingRwf!)}
        </strong>
      ) : null}
      {cart && !offline ? (
        <div className={styles.total}>
          {count} {count === 1 ? t("item", "article") : t("items", "articles")}{" "}
          · {t("Subtotal", "Sous-total")} {formatRwf(cart.subtotalRwf)}
        </div>
      ) : null}
      <div className={styles.actions}>
        {payload.undo?.length && !changed ? (
          <button
            type="button"
            data-bag-undo=""
            onClick={() => void restore()}
            aria-disabled={undo === "saving"}
          >
            {undo === "saving"
              ? t("Undoing…", "Annulation…")
              : t("Undo", "Annuler")}
          </button>
        ) : null}
        <button
          type="button"
          ref={view}
          data-bag-view=""
          className={styles.view}
          onClick={open}
        >
          {t("View cart", "Voir le panier")}
        </button>
      </div>
    </div>
  );
}
