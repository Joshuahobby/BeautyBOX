"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { api, isDefiniteRejection } from "@/lib/api-client";
import { MAX_STOCK, wholeNumber } from "@/lib/vendor-product-form";
import { PRODUCT_COPY, STOCK_COPY } from "./labels";
import styles from "./Vendor.module.css";

type Stock = { onHand: number; reserved: number; version: number };
type Props = Stock & { sellerId: string; productId: string; variantId: string; option: string | null };

/** Each option saves independently of the product form. Only confirmed changes advance the lot version. */
export function StockStepper({ sellerId, productId, variantId, option, onHand, reserved, version }: Props) {
  const router = useRouter();
  const [stock, setStock] = useState({ onHand, reserved, version });
  const [pending, setPending] = useState(0);
  const [sending, setSending] = useState(false);
  const [quantity, setQuantity] = useState("");
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [needsReload, setNeedsReload] = useState(false);
  const queued = useRef<{ timer: number; send: () => void } | null>(null);
  const shown = stock.onHand + pending;
  const blocked = sending || needsReload;
  const suffix = option === null ? "" : `-${variantId}`;

  // Finish the last burst of taps even if the seller immediately leaves the page.
  useEffect(() => {
    const flush = () => {
      if (!queued.current) return;
      window.clearTimeout(queued.current.timer);
      queued.current.send();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);

  async function send(delta: number, restock: boolean) {
    queued.current = null;
    setSending(true);
    setSaved(false);
    setError("");
    try {
      const receipt = await api<Stock>(`/vendor/products/${productId}/stock`, {
        method: "POST", keepalive: true,
        body: { variantId, expectedSellerId: sellerId, expectedVersion: stock.version, delta },
      });
      setStock(receipt);
      if (restock) setQuantity("");
      setSaved(true);
      // Added stock can put an approved product in the shop (R16): reload the page's shop status.
      if (delta > 0) router.refresh();
    } catch (caught) {
      // Never apply the same delta automatically after a conflict or a lost response.
      setError(isDefiniteRejection(caught) ? caught.message : STOCK_COPY.uncertain);
      setNeedsReload(true);
    } finally {
      setSending(false);
      setPending(0);
    }
  }

  function step(by: 1 | -1) {
    if (blocked || shown + by < stock.reserved || shown + by > MAX_STOCK) return;
    if (queued.current) window.clearTimeout(queued.current.timer);
    const delta = pending + by;
    setSaved(false);
    setError("");
    setPending(delta);
    const submit = () => void send(delta, false);
    queued.current = delta ? { timer: window.setTimeout(submit, 600), send: submit } : null;
  }

  function restock() {
    if (blocked || pending) return;
    const delta = wholeNumber(quantity, MAX_STOCK - stock.onHand);
    if (!delta) {
      setError(STOCK_COPY.invalid);
      return;
    }
    void send(delta, true);
  }

  return (
    <fieldset className={styles.plainFieldset}>
      <legend className="label-text u-w-500">{option ? `${option} · ` : ""}{STOCK_COPY.quantity}</legend>
      {/* aria-disabled keeps the button focused when a tap reaches the floor or starts a save. */}
      <div className={styles.stockControls}>
        <Button variant="secondary" aria-label={STOCK_COPY.decrease(option)} aria-disabled={blocked || shown <= stock.reserved}
          aria-describedby={stock.reserved ? `stock-floor${suffix}` : undefined} onClick={() => step(-1)}>
          <Minus size={20} aria-hidden="true" />
        </Button>
        <strong className="tabular">{PRODUCT_COPY.inStock(shown)}</strong>
        <Button variant="secondary" aria-label={STOCK_COPY.increase(option)} aria-disabled={blocked || shown >= MAX_STOCK} onClick={() => step(1)}>
          <Plus size={20} aria-hidden="true" />
        </Button>
      </div>
      {stock.reserved > 0 ? (
        <p className="label-text tabular" id={`stock-floor${suffix}`}>{STOCK_COPY.reserved(stock.reserved)}</p>
      ) : null}
      <div className={styles.restock}>
        <TextField label={STOCK_COPY.restock} inputMode="numeric" autoComplete="off" required={false}
          value={quantity} readOnly={blocked} onChange={event => setQuantity(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Enter") {
              event.preventDefault();
              restock();
            }
          }} />
        <Button variant="secondary" aria-disabled={blocked || pending !== 0} onClick={restock}>{STOCK_COPY.add}</Button>
      </div>
      {/* Only while the request is in flight, not while taps are still being gathered (founder, Task 5). */}
      {sending ? <p className={styles.lead}>{STOCK_COPY.saving}</p> : null}
      <p id={`stock-announcement${suffix}`} role="status" className={error ? "label-text u-danger" : "label-text"}>
        {error || (saved ? STOCK_COPY.saved(stock.onHand) : "")}
      </p>
    </fieldset>
  );
}
