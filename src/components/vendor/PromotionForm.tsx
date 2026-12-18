"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { bundleSetPrice } from "@/lib/bundle-price";
import { discountBand, offerUnitPrice } from "@/lib/offer-price";
import { promotionProblem } from "@/lib/vendor-promotion-form";
import type { promotionProducts, VendorPromotions } from "@/modules/vendors/promotions";
import { PROMOTION_COPY as copy } from "./labels";
import { StepUpDialog } from "./StepUpDialog";
import styles from "./Vendor.module.css";

type Products = Awaited<ReturnType<typeof promotionProducts>>;
type Props = { sellerId: string; email: string; products: Products; promotions: VendorPromotions; at: string };
const date = new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Kigali", dateStyle: "medium", timeStyle: "short" });
// datetime-local has no offset. Both the initial value and the request use Kigali (UTC+2).
const localStart = (at: string) => new Date(Date.parse(at) + 7200000).toISOString().slice(0, 16);
const iso = (value: string) => value + (value.length === 16 ? ":00" : "") + "+02:00";

function PriceRange({ prices }: { prices: number[] }) {
  const low = Math.min(...prices);
  const high = Math.max(...prices);
  return <><Money amount={low} />{low !== high && <> {copy.range} <Money amount={high} /></>}</>;
}

function Preview({ products, percent, offers, start }: {
  products: Products; percent: number; offers: VendorPromotions["offers"]; start: string;
}) {
  const items = products.map(product => {
    const offer = offers.find(o => o.productId === product.id && Date.parse(o.startsAt) <= Date.parse(start)
      && Date.parse(start) < Date.parse(o.endsAt));
    return product.prices.map(regularUnitPriceRwf => ({
      regularUnitPriceRwf, unitPriceRwf: offerUnitPrice(regularUnitPriceRwf, offer?.percentOff ?? 0),
    }));
  });
  // Round each option before taking the range. Small prices can round back to the regular price.
  const totals = (discount: number) => [Math.min, Math.max].map(bound =>
    items.reduce((sum, options) => sum + bound(...options.map(option => bundleSetPrice([option], discount))), 0));
  return (
    <div className="tabular">
      <p>{copy.before} <PriceRange prices={totals(0)} /></p>
      <p><strong>{copy.after} <PriceRange prices={totals(percent)} /></strong></p>
    </div>
  );
}

export function PromotionForm({ sellerId, email, products, promotions, at }: Props) {
  const router = useRouter();
  const [bundle, setBundle] = useState(false);
  const [ids, setIds] = useState<string[]>([]);
  const [name, setName] = useState("");
  const [discount, setDiscount] = useState("");
  const [start, setStart] = useState(localStart(at));
  const [end, setEnd] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const result = useRef<HTMLParagraphElement>(null);
  // The code window opens from the form submit, so Radix has no trigger to send the cursor back to.
  const form = useRef<HTMLFormElement>(null);
  // Read when the code window closes: after a save the cursor goes to the result, not back to the button.
  const announced = useRef("");
  const retry = useRef<{ intent: string; key: string } | null>(null);
  const percentOff = Number(discount);
  const band = discountBand(percentOff);
  const selected = products.filter(p => ids.includes(p.id));
  // The first thing left wrong, in form order; the price preview shows once the products and discount are right.
  const problem = promotionProblem({ bundle, name, selected: selected.length, discount, start, end });
  // The price preview needs only the products and the discount, so it ignores the name and the dates.
  const valid = promotionProblem({ bundle, name: "-", selected: selected.length, discount, start: "-", end: "-" }) === null;
  const shared = { percentOff, startsAt: iso(start), previewConfirmed: confirmed };
  const payload = bundle
    ? { ...shared, name, productIds: ids, ...(end && { endsAt: iso(end) }) }
    : { ...shared, productId: ids[0]!, endsAt: iso(end) };
  const preview = valid && <Preview products={selected} percent={percentOff}
    offers={bundle ? promotions.offers : []} start={payload.startsAt} />;
  const current = [...promotions.offers, ...promotions.bundles];

  function announce(value: string) {
    announced.current = value;
    setMessage(value);
    requestAnimationFrame(() => result.current?.focus());
  }

  async function save(path: string, body: object, success: string, stepUp?: { challengeId: string; code: string }) {
    setBusy(true);
    announced.current = "";
    setMessage("");
    const intent = JSON.stringify([path, body, stepUp?.challengeId]);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      await api("/vendor/promotions/" + path, { method: "POST", idempotencyKey: retry.current.key,
        body: { ...body, expectedSellerId: sellerId, stepUp } });
      retry.current = null;
      setOpen(false);
      setConfirmed(false);
      if (!path.endsWith("/end")) {
        setIds([]);
        setDiscount("");
        setName("");
        setEnd("");
      }
      router.refresh();
      announce(success);
    } catch (error) {
      if (stepUp && error instanceof ApiError && error.reason === "PROOF_REJECTED") throw error;
      setOpen(false);
      announce(error instanceof ApiError ? error.message : copy.failed);
    } finally {
      setBusy(false);
    }
  }

  const create = (proof?: { challengeId: string; code: string }) =>
    save(bundle ? "bundles" : "offers", payload, bundle ? copy.createdBundle : copy.createdOffer, proof);

  return (
    <div className={`${styles.stack} ${styles.promotion}`}>
      {products.length ? (
        <form ref={form} className={styles.stack} noValidate onSubmit={event => {
          event.preventDefault();
          if (problem) return announce(problem);
          if (band === "STEP_UP") {
            // A message from an earlier save must not pull the cursor away when this window is cancelled.
            announced.current = "";
            setOpen(true);
          } else void create();
        }}>
          <fieldset className={`${styles.saveLock} ${styles.stack}`} disabled={busy}>
            <div className={styles.stack} onChangeCapture={() => { setConfirmed(false); setMessage(""); }}>
              <fieldset className={styles.plainFieldset}>
                <legend className={styles.legend}>{copy.kind}</legend>
                <div className={styles.row}>
                  {[false, true].map(mode => (
                    <label className={styles.choice} key={String(mode)}>
                      <input type="radio" name="kind" checked={bundle === mode} onChange={() => { setBundle(mode); setIds([]); }} />
                      {mode ? copy.bundle : copy.offer}
                    </label>
                  ))}
                </div>
              </fieldset>
              {bundle && <TextField label={copy.name} value={name} maxLength={80} onChange={e => setName(e.target.value)} />}
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>{bundle ? copy.chooseMany : copy.chooseOne}</legend>
                {products.map(p => (
                  <label className={styles.choice} key={p.id}>
                    <input type={bundle ? "checkbox" : "radio"} name="products" checked={ids.includes(p.id)}
                      disabled={bundle && ids.length === 6 && !ids.includes(p.id)}
                      onChange={e => setIds(!bundle ? [p.id] : e.target.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))} />
                    <span>{p.title}</span>
                  </label>
                ))}
              </fieldset>
              <TextField label={copy.percent} type="number" inputMode="numeric" min={1} max={90} value={discount}
                onChange={e => setDiscount(e.target.value)} />
              <TextField label={copy.start} type="datetime-local" value={start} onChange={e => setStart(e.target.value)} />
              <TextField label={copy.end} type="datetime-local" optional={bundle} value={end} onChange={e => setEnd(e.target.value)} />
            </div>
            {valid && band !== "NORMAL" ? (
              <fieldset className={styles.fieldset}>
                <legend className={styles.legend}>{band === "STEP_UP" ? copy.steep : copy.warning}</legend>
                {preview}
                <label className={styles.bigChoice}>
                  <input type="checkbox" required checked={confirmed} onChange={e => setConfirmed(e.target.checked)} />
                  {copy.confirm}
                </label>
              </fieldset>
            ) : preview}
            <Button type="submit" disabled={busy}>{bundle ? copy.createBundle : copy.createOffer}</Button>
          </fieldset>
        </form>
      ) : <p>{copy.empty}</p>}
      <p role="status" aria-live="polite" tabIndex={-1} ref={result}>{message}</p>
      {current.length > 0 && <h2 className="section-title">{copy.current}</h2>}
      {current.map(item => {
        const pair = "name" in item;
        return (
          <section className={styles.fieldset} key={item.id} aria-labelledby={`promotion-${item.id}`}>
            <h3 id={`promotion-${item.id}`}>{pair ? item.name : item.productTitle} · {item.percentOff}%</h3>
            <p>{date.format(new Date(item.startsAt))}{item.endsAt && <> {copy.range} {date.format(new Date(item.endsAt))}</>}</p>
            {pair ? (
              <p>{copy.bundleProducts} {item.productIds.map(id => products.find(p => p.id === id)?.title).filter(Boolean).join(", ")}</p>
            ) : null}
            <Button variant="secondary" disabled={busy} aria-describedby={`promotion-${item.id}`} onClick={() => void save(
              `${pair ? "bundles" : "offers"}/${item.id}/end`, {}, pair ? copy.endedBundle : copy.endedOffer,
            )}>{pair ? copy.endBundle : copy.endOffer}</Button>
          </section>
        );
      })}
      {band === "STEP_UP" && valid && (
        <StepUpDialog key={JSON.stringify(payload)} open={open} onOpenChange={setOpen} sellerId={sellerId}
          email={email} version={1} checkReady promotion={{ payload, preview }}
          onSessionError={error => { setOpen(false); announce(error.message); }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            if (announced.current) result.current?.focus();
            else form.current?.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
          }}
          onConfirm={({ challengeId, otp }) => create({ challengeId, code: otp })} />
      )}
    </div>
  );
}
