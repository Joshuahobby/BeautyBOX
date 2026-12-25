"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { AlertCircle, Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import type { ReturnOptions } from "@/modules/returns/requests";
import { formatRwf } from "@/modules/shared/money";
import { detailsLabel, estimateFor, estimateText, reasonText, RETURN_COPY as copy, RETURN_REASONS, type ReturnReason } from "./return-copy";
import order from "./order.module.css";
import styles from "./Returns.module.css";

// Phase 2 M4b (DR-203): the shopper asks for a return, one question at a time. What they entered stays while the
// page is open: through Back, a failed send and a closed dialog. The amounts are the server's own values per unit.

type Step = "items" | "reason" | "sealed" | "details" | "summary";
type Line = ReturnOptions["lines"][number];

const nameOf = (line: Pick<Line, "title" | "attributes">) => [line.title, ...Object.values(line.attributes)].join(", ");

function Problem({ id, children }: { id: string; children: ReactNode }) {
  return (
    <p id={id} role="alert" className={styles.problem}>
      <AlertCircle size={16} aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** `canAsk` turns false under an open window when the page behind it is read again and nothing is left to ask for. */
export function ReturnRequestDialog({ options, canAsk, onOpenChange, onReread }: {
  options: ReturnOptions; canAsk: boolean; onOpenChange: (open: boolean) => void; onReread: (done: string | null) => void;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("items");
  const [units, setUnits] = useState<Record<string, number>>({});
  const [reason, setReason] = useState<ReturnReason | null>(null);
  const [sealed, setSealed] = useState<boolean | null>(null);
  const [details, setDetails] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  // One key for one request: a send whose answer never came is repeated with it, unless the entries changed.
  const intent = useRef<{ key: string; body: string } | null>(null);
  // The page behind may be out of date: it is read again when the dialog closes, so that nothing moves under the shopper.
  const stale = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const moved = useRef(false);

  useEffect(() => {
    if (moved.current) heading.current?.focus();
  }, [step, sent]);

  const lines = options.lines.filter((line) => line.requestableQuantity > 0);
  // The page may have been read again since, with fewer units left.
  const countOf = (line: Line) => Math.min(units[line.orderLineId] ?? 0, line.requestableQuantity);
  const chosen = lines.filter((line) => countOf(line) > 0);
  const steps: Step[] = ["items", "reason", ...(reason === "CHANGE_OF_MIND" ? (["sealed"] as const) : []), "details", "summary"];
  const at = steps.indexOf(step);
  // Until a reason is chosen nobody knows whether the seal is asked about: the shorter way is announced.
  const refused = step === "sealed" && sealed === false;

  function go(to: Step) {
    moved.current = true;
    setProblem(null);
    setError(null);
    setStep(to);
  }

  function forward() {
    const missing =
      step === "items" && chosen.length === 0 ? "Choose at least one item."
        : step === "reason" && !reason ? "Choose a reason."
          : step === "sealed" && sealed === null ? "Tell us whether it is still sealed."
            : null;
    setProblem(missing);
    if (!missing) go(steps[at + 1]!);
  }

  async function send() {
    if (busy || !reason) return;
    const body = {
      reason,
      sealed: reason === "CHANGE_OF_MIND" && sealed === true,
      lines: chosen.map((line) => ({ orderLineId: line.orderLineId, quantity: countOf(line) })),
      details: details.trim(),
    };
    const text = JSON.stringify(body);
    if (intent.current?.body !== text) intent.current = { key: newIdempotencyKey(), body: text };
    setBusy(true);
    setError(null);
    try {
      await api(`/orders/${options.orderId}/return-requests`, { method: "POST", idempotencyKey: intent.current.key, body });
      intent.current = null;
      stale.current = true;
      moved.current = true;
      setSent(true);
    } catch (e) {
      if (isDefiniteRejection(e)) intent.current = null;
      // Also when no answer came: we may have the request.
      stale.current = true;
      const field = e instanceof ApiError ? e.fieldErrors[0] : undefined;
      if (field?.field.startsWith("lines")) {
        go("items");
        setProblem(field.message);
        // The limits beside the items are the old ones: this step shows them, so they are read again now.
        // The window may be closed before they arrive, and its button may then be gone.
        stale.current = false;
        onReread(null);
        router.refresh();
      } else if (field?.field === "details") {
        go("details");
        setProblem(field.message);
      } else {
        setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  function changeOpen(next: boolean) {
    if (busy) return;
    moved.current = false;
    setOpen(next);
    onOpenChange(next);
    if (next) {
      // What was chosen may be in a request by now: then there is nothing to send, and the questions start again.
      if (chosen.length === 0) go("items");
      moved.current = false;
      return;
    }
    if (stale.current) onReread(sent ? copy.received : null);
    if (sent) {
      setSent(false);
      setStep("items");
      setUnits({});
      setReason(null);
      setSealed(null);
      setDetails("");
    }
    if (stale.current) router.refresh();
    stale.current = false;
  }

  const title = { items: "What do you want to return?", reason: "Why do you want to return it?", sealed: "Is it still sealed?", details: "Tell us more", summary: "Check your request" }[step];
  const estimate = reason ? estimateFor(options, Object.fromEntries(chosen.map((line) => [line.orderLineId, countOf(line)])), reason) : null;
  const problemId = "return-problem";
  const describing = problem ? problemId : undefined;

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <Button variant="secondary">{copy.ask}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={order.dialogOverlay} />
        <Dialog.Content aria-modal="true" className={order.dialog} aria-describedby={undefined}>
          <Dialog.Title className="section-title">{copy.ask}</Dialog.Title>
          {sent ? (
            <>
              <h3 ref={heading} tabIndex={-1} className={styles.stepTitle}>{copy.received}</h3>
              <p>{copy.asked}</p>
              <div className={order.actions}>
                <Dialog.Close asChild>
                  <Button>Close</Button>
                </Dialog.Close>
              </div>
            </>
          ) : (
            <>
              <div>
                <p className={styles.step}>Step {at + 1} of {steps.length}</p>
                <h3 ref={heading} tabIndex={-1} id="return-step" className={styles.stepTitle}>{title}</h3>
              </div>

              {!canAsk ? (
                <p className={styles.intro}>{copy.nothingLeft}</p>
              ) : step === "items" ? (
                <ul className={order.lines}>
                  {lines.map((line) => {
                    const count = countOf(line);
                    const name = nameOf(line);
                    const set = (value: number) => {
                      setProblem(null);
                      setUnits((all) => ({ ...all, [line.orderLineId]: Math.max(0, Math.min(line.requestableQuantity, value)) }));
                    };
                    return (
                      <li key={line.orderLineId} className={styles.itemRow}>
                        <span className={styles.itemName}>
                          <strong className={order.lineItemTitle}>{name}</strong>
                          <span className={styles.meta}>You can return {line.requestableQuantity}</span>
                        </span>
                        <span className={styles.stepper} role="group" aria-label={`How many of ${name}`}>
                          <button type="button" className={styles.stepperButton} aria-label={`One fewer ${name}`} aria-disabled={count === 0 || undefined} onClick={() => set(count - 1)}>
                            <Minus size={18} aria-hidden="true" />
                          </button>
                          <output className={styles.count}>
                            {count}
                            <span className="visually-hidden"> to return</span>
                          </output>
                          <button type="button" className={styles.stepperButton} aria-label={`One more ${name}`} aria-disabled={count >= line.requestableQuantity || undefined} aria-describedby={describing} onClick={() => set(count + 1)}>
                            <Plus size={18} aria-hidden="true" />
                          </button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              ) : step === "reason" ? (
                <fieldset className={styles.choices} aria-labelledby="return-step" aria-describedby={describing}>
                  {RETURN_REASONS.map((value) => (
                    <label key={value} className={styles.choice}>
                      <input type="radio" name="return-reason" checked={reason === value} onChange={() => { setProblem(null); setReason(value); }} />
                      {reasonText(value)}
                    </label>
                  ))}
                </fieldset>
              ) : step === "sealed" ? (
                <>
                  <fieldset className={styles.choices} aria-labelledby="return-step" aria-describedby={describing}>
                    <label className={styles.choice}>
                      <input type="radio" name="return-sealed" checked={sealed === true} onChange={() => { setProblem(null); setSealed(true); }} />
                      Yes, it is unopened and sealed
                    </label>
                    <label className={styles.choice}>
                      <input type="radio" name="return-sealed" checked={sealed === false} onChange={() => { setProblem(null); setSealed(false); }} />
                      No, it has been opened
                    </label>
                  </fieldset>
                  {refused ? (
                    <Notice tone="warning" title={copy.opened} role="status" actions={<Link href="/help" className={order.inlineHelpLink}>Open Help</Link>}>
                      <p>{copy.openedHelp}</p>
                    </Notice>
                  ) : null}
                </>
              ) : step === "details" && reason ? (
                <TextAreaField id="return-details" label={detailsLabel(reason)} optional rows={4} maxLength={500} value={details} error={problem}
                  help="At most 500 characters." onChange={(e) => { setProblem(null); setDetails(e.target.value); }} />
              ) : reason && estimate ? (
                <>
                  <ul className={styles.items}>
                    {chosen.map((line) => <li key={line.orderLineId}>{countOf(line)} × {nameOf(line)}</li>)}
                  </ul>
                  <dl className={styles.sums}>
                    <div><dt>Reason</dt><dd>{reasonText(reason)}</dd></div>
                    <div><dt>Value of the items</dt><dd className="tabular">{formatRwf(estimate.itemsRwf)}</dd></div>
                    {estimate.deliveryRefundRwf > 0 ? <div><dt>Delivery fee, which we pay back</dt><dd className="tabular">{formatRwf(estimate.deliveryRefundRwf)}</dd></div> : null}
                    {estimate.maxCollectionFeeRwf > 0 ? <div><dt>Collection fee, which you pay</dt><dd className="tabular">up to {formatRwf(estimate.maxCollectionFeeRwf)}</dd></div> : null}
                  </dl>
                  {details.trim() ? <p className={styles.words}>{details.trim()}</p> : null}
                  {estimateText(estimate) ? (
                    <div>
                      <p className={styles.estimate + " tabular"}>{estimateText(estimate)}</p>
                      <p className={styles.intro}>{copy.confirmLater}</p>
                    </div>
                  ) : null}
                </>
              ) : null}

              {problem && step !== "details" ? <Problem id={problemId}>{problem}</Problem> : null}
              {error ? <Notice tone="danger" title={error} role="alert" /> : null}
              <div className={order.actions}>
                {at > 0 ? <Button variant="secondary" disabled={busy} onClick={() => go(steps[at - 1]!)}>Back</Button> : null}
                {step === "summary" ? <Button busy={busy} onClick={() => void send()}>{copy.ask}</Button> : refused || !canAsk ? null : <Button onClick={forward}>Continue</Button>}
                {at === 0 ? <Dialog.Close asChild><Button variant="secondary">{canAsk ? "Not now" : "Close"}</Button></Dialog.Close> : null}
              </div>
            </>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
