"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { AlertDialog } from "radix-ui";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Money } from "@/components/ui/Money";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField } from "@/components/ui/TextField";
import { api, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { useEarlyTyping } from "@/lib/use-early-typing";
import type { VendorOrderActionResult, VendorOrderDetail } from "@/modules/orders/vendor-views";
import { percentFromBasisPoints } from "./labels";
import {
  cancelDialogCopy,
  cleanPickupCode,
  itemCountLabel,
  ORDER_COPY as copy,
  orderActions,
  orderProblem,
  orderTimeLabel,
  pickupCodeProblem,
  pickupTriesLeft,
  STOP_STATE_NEXT,
  triesLeftLabel,
  type OrderProblem,
} from "./order-labels";
import { OrderStatePill, PickupStatePill } from "./OrderStatePill";
import styles from "./Vendor.module.css";

type Step = "accept" | "ready" | "pickup-code" | "cancel";
type Sent = { done: true } | { done: false; problem: OrderProblem; order: VendorOrderDetail | null };

/**
 * One of the shop's orders: its items, what the shop keeps, the rider's pickup, and the one step
 * the shop can take now. Every command names the account this screen was opened for
 * (expectedSellerId; 409 ACCOUNT_CHANGED otherwise) and the order version it was read at, carries
 * an Idempotency-Key that is reused only to repeat the same request, and is followed by a fresh read.
 * Nothing about the shopper is shown: the server sends none of it.
 */
export function VendorOrderDetailClient({ sellerId, initial, at }: { sellerId: string; initial: VendorOrderDetail; at: string }) {
  const router = useRouter();
  const [order, setOrder] = useState(initial);
  const [loadedAt, setLoadedAt] = useState(at);
  const [busy, setBusy] = useState<Step | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "danger"; text: string } | null>(null);
  const [stopped, setStopped] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [reason, setReason] = useState<string>(copy.cancelReasonDefault);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const result = useRef<HTMLDivElement>(null);
  const codeInput = useRef<HTMLInputElement>(null);
  const changeCode = (event: React.ChangeEvent<HTMLInputElement>) => {
    setCode(cleanPickupCode(event.target.value));
    setCodeError(null);
  };
  useEarlyTyping<HTMLInputElement>(code, changeCode, codeInput);
  // Read when the cancel window closes: after an outcome the cursor goes to it, not back to the button.
  const announced = useRef(false);
  const sending = useRef(false);
  const retry = useRef<{ intent: string; key: string } | null>(null);

  const path = `/vendor/orders/${order.vendorOrderId}`;
  const actions = orderActions(order);
  const question = cancelDialogCopy(order.reference, order.subtotalRwf);
  const triesLeft = pickupTriesLeft(order.stop?.pickupCodeAttempts ?? 0);

  function announce(tone: "success" | "danger", text: string) {
    announced.current = true;
    setMessage({ tone, text });
    requestAnimationFrame(() => result.current?.focus());
  }

  /** The order as the server has it now, or null when it could not be read (the screen keeps what it shows). */
  async function reload(): Promise<{ order: VendorOrderDetail | null; stopped: OrderProblem | null }> {
    try {
      const fresh = await api<VendorOrderDetail>(`${path}?expectedSellerId=${encodeURIComponent(sellerId)}`);
      setOrder(fresh);
      setLoadedAt(new Date().toISOString());
      return { order: fresh, stopped: null };
    } catch (error) {
      const problem = orderProblem(error);
      if (problem.stopped) {
        setStopped(true);
        setMessage({ tone: "danger", text: problem.message });
        return { order: null, stopped: problem };
      }
      return { order: null, stopped: null };
    }
  }

  async function send(step: Step, body: Record<string, unknown>): Promise<Sent> {
    sending.current = true;
    setBusy(step);
    setMessage(null);
    announced.current = false;
    // The same key only for the same request again: a lost answer is then never a second command.
    const intent = JSON.stringify([step, body]);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      const after = await api<VendorOrderActionResult>(`${path}/${step}`, {
        method: "POST", idempotencyKey: retry.current.key, body: { expectedSellerId: sellerId, ...body },
      });
      retry.current = null;
      // The command's own answer first, in case the fresh read below does not arrive.
      setOrder((shown) => ({
        ...shown,
        state: after.state,
        orderVersion: after.orderVersion,
        stop: shown.stop && after.stopState ? { ...shown.stop, state: after.stopState } : shown.stop,
      }));
      const reloaded = await reload();
      router.refresh();
      if (reloaded.stopped) return { done: false, problem: reloaded.stopped, order: null };
      return { done: true };
    } catch (error) {
      if (isDefiniteRejection(error)) retry.current = null;
      const problem = orderProblem(error);
      if (problem.stopped) {
        setStopped(true);
        return { done: false, problem, order: null };
      }
      const reloaded = problem.reload ? await reload() : null;
      if (reloaded?.stopped) return { done: false, problem: reloaded.stopped, order: null };
      return { done: false, problem, order: reloaded?.order ?? null };
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function step(kind: "accept" | "ready") {
    if (sending.current || stopped) return;
    const sent = await send(kind, { expectedOrderVersion: order.orderVersion });
    if (sent.done) announce("success", kind === "accept" ? copy.accepted : copy.readied);
    else announce("danger", sent.problem.message);
  }

  async function confirmPickup() {
    if (sending.current || stopped) return;
    const typing = pickupCodeProblem(code);
    setCodeError(typing);
    if (typing) return codeInput.current?.focus();
    const sent = await send("pickup-code", { code });
    // A code the server judged is cleared. One that may not have arrived stays, to send again as the same try.
    if (sent.done || sent.problem.reload) setCode("");
    if (sent.done) return announce("success", copy.pickedUp);
    // Another wrong code may have locked the pickup, or the rider may have the goods already: then
    // the field is gone and the reason is said at the top instead.
    const fieldStays = !sent.problem.stopped && (!sent.order || orderActions(sent.order).pickup === "ENTRY");
    if (!fieldStays) return announce("danger", sent.problem.message);
    setCodeError(sent.problem.message);
    requestAnimationFrame(() => codeInput.current?.focus());
  }

  async function confirmCancel() {
    if (sending.current || stopped) return;
    const why = reason.trim();
    setReasonError(why ? null : copy.cancelReasonMissing);
    setCancelError(null);
    if (!why) {
      document.getElementById("cancel-reason")?.focus();
      return;
    }
    const sent = await send("cancel", { expectedOrderVersion: order.orderVersion, reason: why });
    if (sent.done) {
      announce("success", copy.cancelled);
      return setCancelOpen(false);
    }
    // Still cancellable: the reason stays in the window, to try again. Otherwise the window has nothing left to offer.
    if (!sent.problem.stopped && (!sent.order || orderActions(sent.order).canCancel)) return setCancelError(sent.problem.message);
    announce("danger", sent.problem.message);
    setCancelOpen(false);
  }

  return (
    <div className={styles.stack}>
      <div className={styles.orderHead}>
        <h1 className="page-title tabular">{copy.orderName(order.reference)}</h1>
        <OrderStatePill state={order.state} />
      </div>
      <p className={`label-text tabular ${styles.lead}`}>
        {itemCountLabel(order.lineCount)} · {orderTimeLabel(order, loadedAt)}
      </p>

      <div ref={result} tabIndex={-1} className={styles.focusTarget}>
        {stopped ? (
          <Notice tone="danger" title={copy.stoppedTitle} role="alert" actions={<Button variant="secondary" onClick={() => window.location.reload()}>{copy.reload}</Button>}>
            {message ? <p>{message.text}</p> : null}
          </Notice>
        ) : message ? (
          <Notice tone={message.tone} title={message.text} role={message.tone === "danger" ? "alert" : "status"} />
        ) : null}
      </div>

      {order.state === "CANCELLED_BEFORE_PICKUP" ? (
        <Notice title={copy.cancelledTitle}>
          {order.cancellationReason ? <p>{copy.cancelledReason(order.cancellationReason)}</p> : null}
        </Notice>
      ) : null}

      <section className={styles.fieldset} aria-labelledby="order-items-title">
        <h2 id="order-items-title" className="section-title">{copy.items}</h2>
        <ul className={styles.lineList}>
          {order.lines.map((line, index) => {
            const options = Object.values(line.attributes).join(" · ");
            return (
              <li key={`${line.sku}-${index}`} className={styles.lineItem}>
                <div className={styles.lineText}>
                  <strong>{line.title}</strong>
                  {options ? <span className="label-text">{options}</span> : null}
                  <span className={`label-text tabular ${styles.lead}`}>{copy.productCode}: {line.sku}</span>
                  <span className="label-text tabular">
                    {copy.quantity(line.quantity)} · <Money amount={line.unitPriceRwf} /> {copy.each}
                  </span>
                </div>
                <Money amount={line.lineTotalRwf} className={styles.lineTotal} />
              </li>
            );
          })}
        </ul>
      </section>

      <section className={styles.fieldset} aria-labelledby="order-earnings-title">
        <h2 id="order-earnings-title" className="section-title">{copy.earnings}</h2>
        <dl className={styles.amounts}>
          <div>
            <dt>{copy.itemsTotal}</dt>
            <dd><Money amount={order.subtotalRwf} /></dd>
          </div>
          {order.commissionRwf !== null ? (
            <div>
              <dt>{order.commissionBps !== null ? copy.feeWithRate(percentFromBasisPoints(order.commissionBps)) : copy.fee}</dt>
              <dd><Money amount={order.commissionRwf} /></dd>
            </div>
          ) : null}
          {order.vendorNetRwf !== null ? (
            <div>
              <dt>{copy.youKeep}</dt>
              <dd><Money amount={order.vendorNetRwf} className="u-w-700" /></dd>
            </div>
          ) : null}
        </dl>
      </section>

      {order.stop || order.state !== "CANCELLED_BEFORE_PICKUP" ? (
        <section className={styles.fieldset} aria-labelledby="order-pickup-title">
          <h2 id="order-pickup-title" className="section-title">{copy.pickup}</h2>
          <PickupStatePill state={order.stop?.state ?? null} />
          <p className={styles.lead}>{order.stop ? STOP_STATE_NEXT[order.stop.state] : copy.noPickupYet}</p>
        </section>
      ) : null}

      {!stopped && (actions.primary || actions.pickup || actions.canCancel) ? (
        <section className={styles.stack} aria-labelledby="order-next-title">
          <h2 id="order-next-title" className="section-title">{copy.nextStep}</h2>

          {actions.primary === "ACCEPT" ? (
            <Button full busy={busy === "accept"} busyLabel={copy.accepting} disabled={busy !== null} onClick={() => void step("accept")}>{copy.accept}</Button>
          ) : null}
          {actions.primary === "READY" ? (
            <Button full busy={busy === "ready"} busyLabel={copy.markingReady} disabled={busy !== null} onClick={() => void step("ready")}>{copy.ready}</Button>
          ) : null}

          {actions.pickup === "ENTRY" ? (
            <form className={styles.pickupPanel} aria-labelledby="pickup-code-title" noValidate onSubmit={(event) => {
              event.preventDefault();
              void confirmPickup();
            }}>
              <h3 id="pickup-code-title" className={styles.pickupTitle}>{copy.pickupTitle}</h3>
              <p id="pickup-code-lead" className={styles.pickupLead}>{copy.pickupLead}.</p>
              <div className={styles.field}>
                <label htmlFor="pickup-code" className="label-text u-w-700">{copy.pickupField}</label>
                <input id="pickup-code" ref={codeInput} className={styles.pickupInput} type="text" inputMode="numeric" pattern="[0-9]*" maxLength={4}
                  autoComplete="off" enterKeyHint="done" required value={code} readOnly={busy !== null}
                  aria-invalid={codeError ? true : undefined}
                  aria-describedby={`${codeError ? "pickup-code-error " : ""}pickup-code-lead pickup-code-tries`}
                  onChange={changeCode} />
                {codeError ? (
                  <p id="pickup-code-error" role="alert" className={styles.fieldError}>
                    <AlertCircle size={16} aria-hidden="true" />
                    {codeError}
                  </p>
                ) : null}
                <p id="pickup-code-tries" className="label-text tabular">{triesLeftLabel(triesLeft)}</p>
              </div>
              <Button type="submit" variant="accent" full busy={busy === "pickup-code"} busyLabel={copy.confirmingPickup} disabled={busy !== null}>
                {copy.confirmPickup}
              </Button>
            </form>
          ) : null}
          {actions.pickup === "LOCKED" ? (
            <Notice tone="warning" title={copy.pickupLockedTitle}>
              <p>{copy.pickupLocked}</p>
            </Notice>
          ) : null}

          {actions.canCancel ? (
            <div className={styles.dangerZone}>
              <p id="out-of-stock-lead" className={`label-text ${styles.lead}`}>{copy.outOfStockLead}</p>
              <AlertDialog.Root open={cancelOpen} onOpenChange={(open) => {
                if (sending.current) return;
                if (open) {
                  announced.current = false;
                  setReasonError(null);
                  setCancelError(null);
                }
                setCancelOpen(open);
              }}>
                <AlertDialog.Trigger asChild>
                  <Button variant="secondary" disabled={busy !== null} aria-describedby="out-of-stock-lead">{copy.outOfStock}</Button>
                </AlertDialog.Trigger>
                <AlertDialog.Portal>
                  <AlertDialog.Overlay className={styles.dialogOverlay} />
                  <AlertDialog.Content className={styles.dialog}
                    onEscapeKeyDown={(event) => {
                      if (sending.current) event.preventDefault();
                    }}
                    onCloseAutoFocus={(event) => {
                      if (!announced.current) return;
                      event.preventDefault();
                      result.current?.focus();
                    }}>
                    <AlertDialog.Title className="section-title tabular">{question.title}</AlertDialog.Title>
                    <AlertDialog.Description className="tabular">{question.description}</AlertDialog.Description>
                    <TextAreaField id="cancel-reason" label={copy.cancelReason} help={copy.cancelReasonHelp} error={reasonError} rows={2} maxLength={500} required
                      value={reason} readOnly={busy !== null} onChange={(event) => {
                        setReason(event.target.value);
                        if (reasonError) setReasonError(null);
                      }} />
                    {cancelError ? (
                      <p role="alert" className={styles.fieldError}>
                        <AlertCircle size={16} aria-hidden="true" />
                        {cancelError}
                      </p>
                    ) : null}
                    <div className={styles.actions}>
                      <AlertDialog.Cancel asChild>
                        <Button variant="secondary" disabled={busy !== null}>{copy.cancelKeep}</Button>
                      </AlertDialog.Cancel>
                      <Button variant="accent" busy={busy === "cancel"} busyLabel={copy.cancelling} onClick={() => void confirmCancel()}>{copy.cancelConfirm}</Button>
                    </div>
                  </AlertDialog.Content>
                </AlertDialog.Portal>
              </AlertDialog.Root>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
