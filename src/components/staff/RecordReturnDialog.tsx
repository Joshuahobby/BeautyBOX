"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { formatRwf } from "@/modules/shared/money";
import { announceStaff } from "./StaffAnnouncer";
import styles from "./Staff.module.css";
import local from "./RecordReturnDialog.module.css";

// Staff → Orders → Record a return (Phase 2 M3a Task 10). Built like the other staff dialogs
// (the Radix frame, the shared fields and buttons, one idempotency key kept across a retry), but
// as its own component because it needs a unit stepper per item, a reason group and a refund
// preview, which ActionDialog's flat field list cannot hold. The refund shown is computed by the
// server (the same POST with dryRun, which writes nothing) and is what the confirm step records.

type Reason = "CHANGE_OF_MIND" | "FAULTY" | "DAMAGED" | "WRONG_ITEM" | "EXPIRED";
type Disposition = "RESTOCK" | "RETURN_TO_SELLER" | "WRITE_OFF";

const REASONS: { value: Reason; label: string }[] = [
  { value: "CHANGE_OF_MIND", label: "Change of mind (unopened and sealed)" },
  { value: "FAULTY", label: "Faulty" },
  { value: "DAMAGED", label: "Damaged" },
  { value: "WRONG_ITEM", label: "Wrong item" },
  { value: "EXPIRED", label: "Expired" },
];

const DISPOSITION_LABEL: Record<Disposition, string> = {
  RESTOCK: "Put back on the shelf",
  RETURN_TO_SELLER: "Return to the shop",
  WRITE_OFF: "Write off",
};

const NOT_SEALED_MESSAGE = "A change of mind return is accepted only for an unopened, sealed item.";
const LATE_MESSAGE = "The 7-day return window has passed. Only an administrator can accept this return, with a reason.";

export type ReturnableLine = {
  orderLineId: string;
  title: string;
  sku: string;
  attributes: Record<string, string>;
  quantity: number;
  sellerType: "FIRST_PARTY" | "THIRD_PARTY";
  returnedQuantity: number;
  returnableQuantity: number;
};

export type RecordReturnDialogProps = {
  orderId: string;
  orderReference: string;
  lines: ReturnableLine[];
  /** The order's delivery fee: the most a collection fee can be. */
  deliveryRwf: number;
  /** What the shopper paid for delivery: the collection fee starts here (founder, 21 December 2026). */
  defaultCollectionFeeRwf: number;
  /** False after the 7-day window: only an ADMIN gets this far, and must say why. */
  withinWindow: boolean;
  /**
   * The shopper's open request this return answers (M4b, DR-203). `lines` are then the units still to be recorded for
   * it; the dialog starts from what the shopper said, and staff may change it after the check. The window plays no part:
   * the shopper asked in time.
   */
  request?: { id: string; reason: Reason; sealed: boolean; maxCollectionFeeRwf: number; triggerLabel: string };
};

type ReturnResult = {
  id: string | null;
  netRwf: number;
  collectionFeeRwf: number;
  deliveryRefundRwf: number;
  refundRwf: number;
  shortfallRwf: number;
  reason: Reason;
};

type Body = {
  lines: { orderLineId: string; quantity: number }[];
  reason: Reason;
  sealed: boolean;
  disposition: Disposition;
  collectionFeeRwf: number;
  note: string;
  outsideWindowReason?: string;
  returnRequestId?: string;
};

type Step = "details" | "review" | "done";

/** The refund as the shopper and Finance will see it: what pawaPay pays, and what BeautyBOX pays directly. */
function RefundSummary({ result }: { result: ReturnResult }) {
  return (
    <dl className={local.summary}>
      <dt>Items returned</dt>
      <dd>{formatRwf(result.netRwf)}</dd>
      {result.reason === "CHANGE_OF_MIND" && result.collectionFeeRwf > 0 ? (
        <>
          <dt>Collection fee</dt>
          <dd>−{formatRwf(result.collectionFeeRwf)}</dd>
        </>
      ) : null}
      {result.deliveryRefundRwf > 0 ? (
        <>
          <dt>Delivery fee refunded</dt>
          <dd>{formatRwf(result.deliveryRefundRwf)}</dd>
        </>
      ) : null}
      <dt className={local.summaryTotal}>Refund to the customer</dt>
      <dd className={local.summaryTotal}>{formatRwf(result.refundRwf)}</dd>
      {result.shortfallRwf > 0 ? (
        <>
          <dt className={local.summarySub}>Through pawaPay</dt>
          <dd className={local.summarySub}>{formatRwf(result.refundRwf - result.shortfallRwf)}</dd>
          <dt className={local.summarySub}>Paid by BeautyBOX directly</dt>
          <dd className={local.summarySub}>{formatRwf(result.shortfallRwf)}</dd>
        </>
      ) : null}
    </dl>
  );
}

export function RecordReturnDialog(props: RecordReturnDialogProps) {
  const router = useRouter();
  const returnable = props.lines.filter((l) => l.returnableQuantity > 0);
  const { request } = props;
  const withinWindow = props.withinWindow || request !== undefined;
  const name = request ? "Record this return" : "Record a return";
  // For a change of mind the shopper pays one collection for the whole request: the second return has what is left of it.
  const feeLimit = (forReason: Reason) => (request && forReason === "CHANGE_OF_MIND" ? request.maxCollectionFeeRwf : props.deliveryRwf);
  const start = {
    units: request ? Object.fromEntries(returnable.map((l) => [l.orderLineId, l.returnableQuantity])) : {},
    reason: request?.reason ?? ("FAULTY" as Reason),
    sealed: request?.sealed ?? false,
    fee: String(Math.min(props.defaultCollectionFeeRwf, feeLimit(request?.reason ?? "FAULTY"))),
  };
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("details");
  const [units, setUnits] = useState<Record<string, number>>(start.units);
  const [reason, setReason] = useState<Reason>(start.reason);
  const [sealed, setSealed] = useState(start.sealed);
  const [chosenDisposition, setChosenDisposition] = useState<Disposition | null>(null);
  const [fee, setFee] = useState(start.fee);
  const [note, setNote] = useState("");
  const [lateReason, setLateReason] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<ReturnResult | null>(null);
  const [recorded, setRecorded] = useState<ReturnResult | null>(null);
  // True while the outcome of the confirmed request is unknown: its key and body are reused.
  const [uncertain, setUncertain] = useState(false);
  const intent = useRef<{ key: string; body: Body } | null>(null);
  // Refused: the order is not what this page shows any more, and is read again when the dialog closes.
  const stale = useRef(false);

  // The page may have been read again since, with fewer units left.
  const countOf = (l: (typeof props.lines)[number]) => Math.min(units[l.orderLineId] ?? 0, l.returnableQuantity);
  const chosen = props.lines.filter((l) => countOf(l) > 0);
  const allFirstParty = chosen.every((l) => l.sellerType === "FIRST_PARTY");
  const allShop = chosen.length > 0 && chosen.every((l) => l.sellerType === "THIRD_PARTY");
  const dispositions: Disposition[] = allShop ? ["RETURN_TO_SELLER", "WRITE_OFF"] : allFirstParty ? ["RESTOCK", "WRITE_OFF"] : ["WRITE_OFF"];
  // A change of mind goes back on BeautyBOX's shelf, or back to the shop that sold it; anything damaged is written off.
  const wanted: Disposition = chosenDisposition ?? (reason === "CHANGE_OF_MIND" ? (allShop ? "RETURN_TO_SELLER" : "RESTOCK") : "WRITE_OFF");
  const disposition: Disposition = dispositions.includes(wanted) ? wanted : "WRITE_OFF";
  const locked = busy || uncertain;

  function reset() {
    setStep("details");
    setUnits(start.units);
    setReason(start.reason);
    setSealed(start.sealed);
    setChosenDisposition(null);
    setFee(start.fee);
    setNote("");
    setLateReason("");
    setErrors({});
    setError(null);
    setPreview(null);
    setRecorded(null);
    setUncertain(false);
    intent.current = null;
  }

  function stepUnits(line: ReturnableLine, delta: number) {
    setUnits((prev) => {
      const next = Math.min(line.returnableQuantity, Math.max(0, (prev[line.orderLineId] ?? 0) + delta));
      return { ...prev, [line.orderLineId]: next };
    });
  }

  /** The request, or null with the problems shown next to the fields. */
  function buildBody(): Body | null {
    const problems: Record<string, string> = {};
    if (chosen.length === 0) problems.lines = "Choose at least one item to return.";
    if (reason === "CHANGE_OF_MIND" && !sealed) problems.sealed = NOT_SEALED_MESSAGE;
    const feeText = fee.trim();
    const feeRwf = Number(feeText);
    if (!/^\d+$/.test(feeText) || !Number.isSafeInteger(feeRwf)) problems.collectionFeeRwf = "Enter a whole amount in RWF, or 0.";
    else if (feeRwf > feeLimit(reason)) {
      problems.collectionFeeRwf = feeLimit(reason) < props.deliveryRwf
        ? `At most ${formatRwf(feeLimit(reason))}: the rest of the fee was taken with an earlier return of this request.`
        : `At most the delivery fee (${formatRwf(props.deliveryRwf)}).`;
    }
    if (!note.trim()) problems.note = "Required.";
    if (!withinWindow && !lateReason.trim()) problems.outsideWindowReason = "Required.";
    setErrors(problems);
    const first = Object.keys(problems)[0];
    if (first) {
      // The lines have no single field: the first "One more" button is where the next action is.
      const target = first === "lines" && returnable[0] ? `return-more-${returnable[0].orderLineId}` : `return-${first}`;
      document.getElementById(target)?.focus();
      return null;
    }
    return {
      lines: chosen.map((l) => ({ orderLineId: l.orderLineId, quantity: countOf(l) })),
      reason,
      sealed,
      disposition,
      collectionFeeRwf: feeRwf,
      note: note.trim(),
      ...(withinWindow ? {} : { outsideWindowReason: lateReason.trim() }),
      ...(request ? { returnRequestId: request.id } : {}),
    };
  }

  function showError(e: unknown) {
    if (isDefiniteRejection(e)) stale.current = true;
    if (e instanceof ApiError) {
      setError(e.message);
      if (e.fieldErrors.length > 0) {
        setErrors(Object.fromEntries(e.fieldErrors.map((f) => [f.field.replace(/^lines\[\d+\]\..*/, "lines"), f.message])));
      }
    } else {
      setError("Something went wrong. Please try again.");
    }
  }

  async function review(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    const body = buildBody();
    if (!body) return;
    setBusy(true);
    setError(null);
    try {
      // Nothing is written: the server answers with the amounts it would record.
      const result = await api<ReturnResult>(`/staff/orders/${props.orderId}/returns`, {
        method: "POST",
        idempotencyKey: newIdempotencyKey(),
        body: { ...body, dryRun: true },
      });
      setPreview(result);
      intent.current = { key: newIdempotencyKey(), body };
      setStep("review");
    } catch (e) {
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (busy || !intent.current) return;
    const original = intent.current;
    setBusy(true);
    setError(null);
    try {
      const result = await api<ReturnResult>(`/staff/orders/${props.orderId}/returns`, {
        method: "POST",
        idempotencyKey: original.key,
        body: original.body,
      });
      intent.current = null;
      setUncertain(false);
      setRecorded(result);
      setStep("done");
      announceStaff(`Return recorded. Refund to the customer: ${formatRwf(result.refundRwf)}.`);
    } catch (e) {
      // Keep the key unless the server definitely refused the request: after a network error the
      // return may have been recorded, and the same key makes the retry safe.
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) {
        intent.current = null;
        setStep("details");
      }
      showError(e);
    } finally {
      setBusy(false);
    }
  }

  function changeOpen(next: boolean) {
    if (busy) return;
    if (!next && step === "done") {
      // The page is refreshed only now, so the result stays on screen until it is closed.
      reset();
      router.refresh();
    } else if (!next) {
      if (!uncertain) setError(null);
      if (stale.current) router.refresh();
    }
    if (!next) stale.current = false;
    setOpen(next);
  }

  const describedBy = "record-return-summary";

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <Button variant="secondary">{request?.triggerLabel ?? name}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog} aria-describedby={describedBy}>
          <Dialog.Title className="section-title">{name}</Dialog.Title>
          <div id={describedBy}>
            <p>
              Order {props.orderReference}. Record what the rider collected and Ops inspected. The refund is worked out by the server and shown before anything is saved.
            </p>
            {request ? <p>It starts with what the shopper asked for. Change it if the check shows something else.</p> : null}
          </div>

          {step === "done" && recorded ? (
            <div className={styles.stack}>
              <Notice tone="success" title="Return recorded" role="status">
                <RefundSummary result={recorded} />
              </Notice>
              <div className={styles.row}>
                <Dialog.Close asChild>
                  <Button variant="secondary">Close</Button>
                </Dialog.Close>
              </div>
            </div>
          ) : step === "review" && preview ? (
            <div className={styles.stack}>
              <h3 className="label-text">Refund preview</h3>
              <RefundSummary result={preview} />
              {uncertain ? (
                <Notice tone="warning" title="Outcome not confirmed" role="status">
                  <p>Check the outcome with the same request before making another change. You can close and reopen this dialog.</p>
                </Notice>
              ) : null}
              {error ? <Notice tone="danger" title={error} role="alert" /> : null}
              <div className={styles.row}>
                <Button variant="secondary" onClick={() => setStep("details")} disabled={locked}>
                  Back
                </Button>
                <Button busy={busy} onClick={confirm}>
                  {uncertain ? "Check action outcome" : "Record return"}
                </Button>
              </div>
            </div>
          ) : (
            <form className={styles.formGrid} onSubmit={review} noValidate>
              {!withinWindow ? <Notice tone="warning" title={LATE_MESSAGE} /> : null}

              <fieldset className={local.fieldset} disabled={locked}>
                <legend>Items returned</legend>
                <ul className={local.itemList}>
                  {returnable.map((line) => {
                    const count = countOf(line);
                    const attributes = Object.values(line.attributes).join(", ");
                    // Two variants of one product must not share a name: the shade and size are part of it.
                    const itemLabel = attributes ? `${line.title}, ${attributes}` : line.title;
                    const atMin = count === 0;
                    const atMax = count >= line.returnableQuantity;
                    return (
                      <li key={line.orderLineId} className={local.item}>
                        <p className={local.itemName}>
                          {line.title}
                          {attributes ? ` · ${attributes}` : ""}
                        </p>
                        <p className={`label-text ${local.itemMeta}`}>
                          <code>{line.sku}</code> · delivered {line.quantity}
                          {line.returnedQuantity > 0 ? ` · already returned ${line.returnedQuantity}` : ""}
                        </p>
                        <div className={local.stepper} role="group" aria-label={`Units of ${itemLabel} to return`}>
                          <button
                            type="button"
                            className={local.stepperButton}
                            aria-label={`One fewer ${itemLabel}`}
                            aria-disabled={atMin || undefined}
                            onClick={() => stepUnits(line, -1)}
                          >
                            −
                          </button>
                          <output className={local.stepperValue}>
                            {count}
                            <span className="visually-hidden"> to return</span>
                          </output>
                          <button
                            type="button"
                            className={local.stepperButton}
                            id={`return-more-${line.orderLineId}`}
                            aria-label={`One more ${itemLabel}`}
                            aria-disabled={atMax || undefined}
                            onClick={() => stepUnits(line, 1)}
                          >
                            +
                          </button>
                          <span className="label-text muted">of {line.returnableQuantity} that can be returned</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {errors.lines ? (
                  <p role="alert" id="return-lines-error">
                    {errors.lines}
                  </p>
                ) : null}
              </fieldset>

              <fieldset className={local.fieldset} disabled={locked}>
                <legend>Reason for the return</legend>
                {REASONS.map((r) => (
                  <label key={r.value} className={styles.confirmCheck}>
                    <input type="radio" name="return-reason" checked={reason === r.value} onChange={() => setReason(r.value)} />
                    {r.label}
                  </label>
                ))}
              </fieldset>

              <div className={styles.stack}>
                <label className={styles.confirmCheck}>
                  <input
                    id="return-sealed"
                    type="checkbox"
                    checked={sealed}
                    disabled={locked}
                    aria-invalid={errors.sealed ? true : undefined}
                    aria-describedby={errors.sealed ? "return-sealed-error" : undefined}
                    onChange={(e) => setSealed(e.target.checked)}
                  />
                  The item is unopened and sealed
                </label>
                {errors.sealed ? (
                  <p id="return-sealed-error" role="alert">
                    {errors.sealed}
                  </p>
                ) : null}
              </div>

              <fieldset className={local.fieldset} disabled={locked}>
                <legend>What happens to the item</legend>
                {dispositions.map((d) => (
                  <label key={d} className={styles.confirmCheck}>
                    <input type="radio" name="return-disposition" checked={disposition === d} onChange={() => setChosenDisposition(d)} />
                    {DISPOSITION_LABEL[d]}
                  </label>
                ))}
                {!allFirstParty && !allShop ? (
                  <p className="label-text muted">Items from a shop and BeautyBOX items can only be written off together.</p>
                ) : null}
              </fieldset>

              <TextField
                id="return-collectionFeeRwf"
                label="Collection fee"
                inputMode="numeric"
                value={fee}
                disabled={locked}
                error={errors.collectionFeeRwf ?? null}
                help="Starts at the delivery fee. Lower it, or enter 0, if the rider's collection cost less."
                onChange={(e) => setFee(e.target.value)}
              />

              <TextAreaField
                id="return-note"
                label="Note about the items"
                rows={3}
                maxLength={500}
                value={note}
                disabled={locked}
                error={errors.note ?? null}
                help="Recorded in the order history."
                onChange={(e) => setNote(e.target.value)}
              />

              {!withinWindow ? (
                <TextAreaField
                  id="return-outsideWindowReason"
                  label="Why this return is accepted late"
                  rows={3}
                  maxLength={500}
                  value={lateReason}
                  disabled={locked}
                  error={errors.outsideWindowReason ?? null}
                  onChange={(e) => setLateReason(e.target.value)}
                />
              ) : null}

              {uncertain ? (
                <Notice tone="warning" title="Outcome not confirmed" role="status">
                  <p>Check the outcome with the same request before making another change. You can close and reopen this dialog.</p>
                </Notice>
              ) : null}
              {error ? <Notice tone="danger" title={error} role="alert" /> : null}
              <div className={styles.row}>
                <Dialog.Close asChild>
                  <Button variant="secondary">Cancel</Button>
                </Dialog.Close>
                <Button type="submit" busy={busy}>
                  Review refund
                </Button>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
