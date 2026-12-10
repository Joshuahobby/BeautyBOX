"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { api, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import styles from "./orders.module.css";

type Option = { id: string; label: string };
type Draft = { checkoutId: string; revision: number; quoteId: string; totalRwf: number };
type Line = { variantId: string; quantity: number };
export function NewStaffOrder({ options }: { options: Option[] }) {
  const [lines, setLines] = useState<Line[]>([]);
  const [variant, setVariant] = useState(options[0]?.id ?? "");
  const [qty, setQty] = useState(1);
  const [name, setName] = useState(""); const [phone, setPhone] = useState(""); const [email, setEmail] = useState("");
  const [lat, setLat] = useState(""); const [lng, setLng] = useState(""); const [landmark, setLandmark] = useState(""); const [instructions, setInstructions] = useState("");
  const [destinationConfirmed, setDestinationConfirmed] = useState(false);
  const [confirmed, setConfirmed] = useState(false); const [payer, setPayer] = useState(""); const [method, setMethod] = useState("MTN_MOMO_RWA");
  const [draft, setDraft] = useState<Draft | null>(null); const [error, setError] = useState(""); const [busy, setBusy] = useState(false); const [done, setDone] = useState(false);
  const [uncertainDraft, setUncertainDraft] = useState(false); const [uncertainPayment, setUncertainPayment] = useState(false);
  const draftIntent = useRef<{ key: string; body: unknown } | null>(null); const paymentIntent = useRef<{ key: string; body: unknown } | null>(null);
  const submitting = useRef(false);
  useEffect(() => {
    if (!busy && !uncertainDraft && !uncertainPayment) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const warnNavigation = (event: MouseEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest("a[href]")) return;
      if (!window.confirm("This order or payment request is still unconfirmed. Check its status before starting another request. Leave this page?")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", warnNavigation, true);
    return () => { window.removeEventListener("beforeunload", warn); document.removeEventListener("click", warnNavigation, true); };
  }, [busy, uncertainDraft, uncertainPayment]);
  async function prepare(e: React.FormEvent) {
    e.preventDefault(); setError("");
    if (submitting.current) return;
    if (!draftIntent.current) {
      if (!lines.length || !destinationConfirmed || !lat.trim() || !lng.trim()) { setError("Add products and confirm the delivery pin."); return; }
      draftIntent.current = { key: newIdempotencyKey(), body: { lines, recipient: { name, phone, ...(email ? { email } : {}), ...(landmark ? { landmark } : {}), ...(instructions ? { instructions } : {}) }, destination: { lat: Number(lat), lng: Number(lng) }, destinationConfirmed: "CUSTOMER_CONFIRMED" } };
    }
    submitting.current = true; setBusy(true);
    try { const result = await api<Draft>("/staff/orders/drafts", { method: "POST", body: draftIntent.current.body, idempotencyKey: draftIntent.current.key }); setDraft(result); setPayer(phone); setUncertainDraft(false); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not prepare the order."); if (isDefiniteRejection(e)) { draftIntent.current = null; setUncertainDraft(false); } else setUncertainDraft(true); }
    finally { submitting.current = false; setBusy(false); }
  }
  async function requestPayment(e: React.FormEvent) {
    e.preventDefault(); setError(""); if (!draft || !draftIntent.current || submitting.current) return;
    if (!paymentIntent.current) {
      if (!confirmed) { setError("Confirm that the customer requested this prompt."); return; }
      paymentIntent.current = { key: newIdempotencyKey(), body: { draftKey: draftIntent.current.key, checkoutId: draft.checkoutId, expectedRevision: draft.revision, quoteId: draft.quoteId, acceptedTotalRwf: draft.totalRwf, method, payerPhone: payer, customerConfirmed: true } };
    }
    submitting.current = true; setBusy(true);
    try { await api("/staff/orders/drafts/payment", { method: "POST", body: paymentIntent.current.body, idempotencyKey: paymentIntent.current.key }); setDone(true); setUncertainPayment(false); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not confirm the payment request."); if (isDefiniteRejection(e)) { paymentIntent.current = null; setUncertainPayment(false); } else setUncertainPayment(true); }
    finally { submitting.current = false; setBusy(false); }
  }
  if (done) return <div className={styles.bulkPanel}><h2>Payment requested</h2><p>The customer must approve the prompt on their phone. The order stays awaiting payment until verified.</p><Link href="/staff/orders">View orders</Link></div>;
  return <details className={styles.bulkPanel}><summary>Create order</summary>
    <p>Enter the customer’s details and confirmed delivery pin. Review the calculated total with them before requesting payment.</p>
    {!draft ? <form onSubmit={prepare} className={styles.manualForm}>
      <fieldset disabled={busy || uncertainDraft}>
        <legend>Order details</legend>
        <label>Product option <select value={variant} onChange={(e) => setVariant(e.target.value)}>{options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</select></label>
        <label>Quantity <input type="number" min="1" max="99" value={qty} onChange={(e) => setQty(Number(e.target.value))} /></label>
        <button type="button" disabled={!variant || lines.length >= 20 || lines.some((l) => l.variantId === variant)} onClick={() => setLines([...lines, { variantId: variant, quantity: qty }])}>Add product</button>
        <ul>{lines.map((l) => <li key={l.variantId}>{options.find((o) => o.id === l.variantId)?.label} × {l.quantity} <button type="button" onClick={() => setLines(lines.filter((x) => x.variantId !== l.variantId))}>Remove</button></li>)}</ul>
        <label>Recipient name <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={120} /></label>
        <label>Delivery phone (+2507…) <input value={phone} onChange={(e) => setPhone(e.target.value)} required type="tel" /></label>
        <label>E-mail (optional) <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" /></label>
        <label>Delivery latitude <input value={lat} onChange={(e) => setLat(e.target.value)} type="number" step="any" required /></label>
        <label>Delivery longitude <input value={lng} onChange={(e) => setLng(e.target.value)} type="number" step="any" required /></label>
        <label>Landmark (optional) <input value={landmark} onChange={(e) => setLandmark(e.target.value)} maxLength={240} /></label>
        <label>Delivery instructions (optional) <input value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={500} /></label>
        <label><input type="checkbox" checked={destinationConfirmed} onChange={(e) => setDestinationConfirmed(e.target.checked)} /> Customer confirmed this delivery pin</label>
        <button type="submit" disabled={busy}>Review total</button>
      </fieldset>
      {uncertainDraft && <button type="submit" disabled={busy}>Retry preparing the same order</button>}
    </form> : <form onSubmit={requestPayment} className={styles.manualForm}>
      <p>Total: <strong>RWF {draft.totalRwf.toLocaleString("en-US")}</strong>. Confirm this amount with the customer.</p>
      <fieldset disabled={busy || uncertainPayment}>
        <legend>Payment prompt</legend>
        <label>Mobile money network <select value={method} onChange={(e) => setMethod(e.target.value)}><option value="MTN_MOMO_RWA">MTN MoMo</option><option value="AIRTEL_RWA">Airtel Money</option></select></label>
        <label>Mobile money number <input type="tel" value={payer} onChange={(e) => setPayer(e.target.value)} required /></label>
        <label><input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The customer requested this prompt and confirmed the amount</label>
        <p>Only the customer enters their PIN. Never ask them to share it.</p>
        <button type="submit" disabled={busy}>Request payment</button>
      </fieldset>
      {uncertainPayment && <><p role="status">The result is not confirmed. Retry this same request; do not start a new order until you check its status.</p><button type="submit" disabled={busy}>Retry the same payment request</button></>}
      {!uncertainPayment && <button type="button" disabled={busy} onClick={() => { setDraft(null); draftIntent.current = null; paymentIntent.current = null; setConfirmed(false); setError(""); }}>Edit order and get a new quote</button>}
    </form>}
    {error && <p role="alert">{error}</p>}
  </details>;
}
