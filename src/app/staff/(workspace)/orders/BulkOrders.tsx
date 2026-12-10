"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import {
  FINANCE_ACTIONS,
  paymentChoices,
  refundChoices,
  type BulkAction as Action,
} from "@/modules/orders/bulk-actions";
import { useBulkSelection, type BulkItem as Item } from "./BulkSelection";
import styles from "./orders.module.css";

type Intent = {
  item: Item;
  body: Record<string, unknown>;
  key: string;
  endpoint: string;
  status: "pending" | "success" | "failed" | "uncertain" | "skipped";
  message?: string;
};
type Recipient = {
  name: string;
  phone: string;
  email: string;
  landmark: string;
  instructions: string;
};
type RecipientState =
  | { status: "ready"; original: Recipient; value: Recipient }
  | { status: "error"; message: string };

const RECIPIENT_FIELDS = [
  ["name", "Recipient name", true],
  ["phone", "Delivery phone", true],
  ["email", "E-mail", false],
  ["landmark", "Landmark", false],
  ["instructions", "Delivery instructions", false],
] as const;

/** Later than now, allowing five minutes for clock drift between devices. */
function isFuture(date: Date): boolean {
  return date.getTime() > Date.now() + 300000;
}

function trimmed(state: RecipientState | undefined): Recipient {
  if (state?.status !== "ready")
    throw new Error("Recipient details are not loaded.");
  const v = state.value;
  return {
    name: v.name.trim(),
    phone: v.phone.trim(),
    email: v.email.trim(),
    landmark: v.landmark.trim(),
    instructions: v.instructions.trim(),
  };
}

/** Each order is independently authorized and committed by the existing command endpoint. */
export function BulkOrders() {
  const router = useRouter();
  const {
    items,
    allowed,
    action,
    setAction,
    selected,
    setSelected,
    ineligible,
    setLocked,
  } = useBulkSelection();
  const [reason, setReason] = useState("");
  const [rider, setRider] = useState("");
  const [when, setWhen] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [custody, setCustody] = useState("RIDER");
  const [fee, setFee] = useState("");
  const [accessCases, setAccessCases] = useState<Record<string, string>>({});
  const [refunds, setRefunds] = useState<
    Record<string, { receiptId: string; amount: string }>
  >({});
  const [finance, setFinance] = useState<
    Record<
      string,
      {
        subjectId: string;
        reviewed: boolean;
        paidAmount: string;
        providerReference: string;
        reason: string;
      }
    >
  >({});
  const [payments, setPayments] = useState<
    Record<string, { phone: string; method: string; confirmed: boolean }>
  >({});
  // Current recipient details, loaded per order only when a correction is being made, so
  // the queue itself never lists contact details (CC-11).
  const [recipients, setRecipients] = useState<Record<string, RecipientState>>(
    {},
  );
  const requested = useRef(new Set<string>());
  const [intents, setIntents] = useState<Intent[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const batchRef = useRef(false);
  const [error, setError] = useState("");
  /** Selected orders that can take the chosen action, in page order. */
  const targets = useMemo(
    () => items.filter((i) => selected.includes(i.id) && !ineligible[i.id]),
    [items, selected, ineligible],
  );
  const excluded = items.filter(
    (i) => selected.includes(i.id) && ineligible[i.id],
  );
  useEffect(() => {
    if (action !== "EDIT_RECIPIENT") return;
    for (const item of targets) {
      if (requested.current.has(item.id)) continue;
      requested.current.add(item.id);
      api<{
        version: number;
        contactVisible: boolean;
        recipient: {
          name: string;
          phone: string;
          email?: string;
          landmark?: string;
          instructions?: string;
        };
      }>(`/staff/orders/${item.id}`)
        .then((order) => {
          const r = order.recipient;
          const value: Recipient = {
            name: r.name,
            phone: r.phone,
            email: r.email ?? "",
            landmark: r.landmark ?? "",
            instructions: r.instructions ?? "",
          };
          setRecipients((current) => ({
            ...current,
            [item.id]: !order.contactVisible
              ? {
                  status: "error",
                  message:
                    "Your role cannot view this order's contact details.",
                }
              : order.version !== item.version
                ? {
                    status: "error",
                    message:
                      "This order changed after the page loaded. Reload the page to correct it.",
                  }
                : { status: "ready", original: value, value },
          }));
        })
        .catch(() => {
          requested.current.delete(item.id);
          setRecipients((current) => ({
            ...current,
            [item.id]: {
              status: "error",
              message:
                "Current details could not be loaded. Open the order to correct them.",
            },
          }));
        });
    }
  }, [action, targets]);
  const unresolved = intents.some((i) => i.status === "uncertain");
  useEffect(() => {
    if (!busy && !unresolved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    const warnNavigation = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || !target.closest("a[href]")) return;
      if (
        !window.confirm(
          "Some results are still pending or unconfirmed. Check the affected records before starting another request. Leave this page?",
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", warn);
    document.addEventListener("click", warnNavigation, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      document.removeEventListener("click", warnNavigation, true);
    };
  }, [busy, unresolved]);
  if (!allowed.length || !items.length) return null;
  const lock = busy || intents.length > 0;
  const financeAction = action !== "" && FINANCE_ACTIONS.has(action);
  const needsReason =
    action !== "" && action !== "REQUEST_PAYMENT" && !financeAction;
  function reset() {
    setIntents([]);
    batchRef.current = false;
    setLocked(false);
    setSelected([]);
    setAction("");
    setReason("");
    setRider("");
    setWhen("");
    setConfirmation("");
    setCustody("RIDER");
    setFee("");
    setRecipients({});
    requested.current.clear();
    setPayments({});
    setAccessCases({});
    setRefunds({});
    setFinance({});
    setError("");
    router.refresh();
  }
  async function run(batch: Intent[]) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    const results = [...batch];
    for (let n = 0; n < results.length; n++) {
      const entry = results[n]!;
      if (entry.status !== "pending" && entry.status !== "uncertain") continue;
      try {
        await api(entry.endpoint, {
          method: "POST",
          body: entry.body,
          idempotencyKey: entry.key,
        });
        results[n] = {
          ...entry,
          status: "success",
          message: entry.endpoint.endsWith("/decision")
            ? "Refund decision recorded; check status"
            : entry.endpoint.endsWith("/reconcile")
              ? "Provider check queued; check status"
              : entry.endpoint.endsWith("/review-resolution")
                ? "Refund review recorded"
                : entry.endpoint.endsWith("/payment")
                  ? "Prompt requested; awaiting verification"
                  : entry.endpoint.endsWith("/access-links")
                    ? "Link reissue queued; check delivery status"
                    : entry.endpoint === "/staff/refunds"
                      ? "Refund requested; awaiting approval"
                      : "Done",
        };
      } catch (e) {
        results[n] = {
          ...entry,
          status: isDefiniteRejection(e) ? "failed" : "uncertain",
          message:
            e instanceof Error ? e.message : "Outcome could not be confirmed.",
        };
      }
      setIntents([...results]);
    }
    busyRef.current = false;
    setBusy(false);
  }
  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busyRef.current || batchRef.current) return;
    setError("");
    if (!action) {
      setError("Choose an action.");
      return;
    }
    if (!selected.length) {
      setError("Select at least one order in the list.");
      return;
    }
    if (!targets.length) {
      setError("None of the selected orders can take this action.");
      return;
    }
    if (needsReason && !reason.trim()) {
      setError("Enter a reason. It is recorded in each order's history.");
      return;
    }
    const ids = targets.map((item) => item.id);
    if (
      financeAction &&
      ids.some((id) => {
        const item = items.find((entry) => entry.id === id);
        const value = finance[id];
        if (
          !item ||
          !value?.reviewed ||
          !value.subjectId ||
          !value.reason.trim()
        )
          return true;
        if (action === "CHECK_PAYMENT")
          return !item.financeAttempts.some(
            (a) =>
              a.id === value.subjectId &&
              (["CREATED", "PENDING"].includes(a.state) || a.flag),
          );
        const refund = item.financeRefunds.find(
          (r) => r.id === value.subjectId,
        );
        if (!refund) return true;
        if (action === "APPROVE_REFUND" || action === "REJECT_REFUND")
          return refund.state !== "REQUESTED";
        if (action === "CHECK_REFUND")
          return !["SUBMITTED", "PENDING"].includes(refund.state);
        if (refund.flag !== "NEEDS_REVIEW") return true;
        if (action === "REFUND_PAID_BY_PROVIDER")
          return (
            refund.state !== "FAILED" ||
            !value.providerReference.trim() ||
            !/^\d+$/.test(value.paidAmount) ||
            Number(value.paidAmount) < 1 ||
            Number(value.paidAmount) > refund.amount
          );
        return false;
      })
    ) {
      setError(
        "For each order, choose an eligible record and confirm its details; provide the provider amount and reference when required.",
      );
      return;
    }
    if (
      action === "REQUEST_REFUND" &&
      ids.some((id) => {
        const value = refunds[id];
        const receipt = items
          .find((item) => item.id === id)
          ?.receipts.find((entry) => entry.id === value?.receiptId);
        return (
          !receipt ||
          !value ||
          !/^\d+$/.test(value.amount) ||
          !Number.isSafeInteger(Number(value.amount)) ||
          Number(value.amount) < 1 ||
          Number(value.amount) > receipt.remaining
        );
      })
    ) {
      setError(
        "Choose an eligible receipt and an amount within its remaining balance for each order.",
      );
      return;
    }
    if (
      action === "REISSUE_ACCESS" &&
      ids.some((id) => !accessCases[id]?.trim())
    ) {
      setError("Enter a verification case reference for each selected order.");
      return;
    }
    if (
      action === "REQUEST_PAYMENT" &&
      ids.some(
        (id) =>
          !items.find((item) => item.id === id)?.payment ||
          !payments[id]?.phone.trim() ||
          !payments[id]?.confirmed,
      )
    ) {
      setError(
        "Each selected order needs a current quote, a payment number and customer confirmation.",
      );
      return;
    }
    if (action === "EDIT_RECIPIENT") {
      const states = ids.map((id) => recipients[id]);
      if (states.some((r) => !r || r.status !== "ready")) {
        setError(
          "Current recipient details must load for each order before you save. Deselect orders that show a problem.",
        );
        return;
      }
      const ready = states as Extract<RecipientState, { status: "ready" }>[];
      if (ready.some((r) => !r.value.name.trim() || !r.value.phone.trim())) {
        setError("Enter a recipient name and phone for each selected order.");
        return;
      }
      const unchanged = targets.filter((item, n) =>
        RECIPIENT_FIELDS.every(
          ([field]) =>
            ready[n]!.value[field].trim() === ready[n]!.original[field].trim(),
        ),
      );
      if (unchanged.length) {
        setError(
          `Nothing was changed for ${unchanged.map((i) => i.reference).join(", ")}. Correct a detail or deselect the order.`,
        );
        return;
      }
    }
    if (
      (action === "ASSIGN_RIDER" || action === "HAND_OVER") &&
      !rider.trim()
    ) {
      setError("Enter the rider reference.");
      return;
    }
    const timed =
      action === "HAND_OVER" ||
      action === "CONFIRM_DELIVERY" ||
      action === "RECORD_FAILED_ATTEMPT";
    const date = new Date(when);
    if (timed && (!when || Number.isNaN(date.getTime()) || isFuture(date))) {
      setError("Enter a valid time that is not in the future.");
      return;
    }
    if (
      action === "OVERRIDE_DELIVERY_FEE" &&
      (!/^\d+$/.test(fee) || Number(fee) < 1 || Number(fee) > 1000000)
    ) {
      setError("Enter a whole delivery fee between 1 and 1,000,000 RWF.");
      return;
    }
    const consequence =
      action === "APPROVE_REFUND"
        ? " Approval reserves money and queues a refund. It is complete only after provider verification."
        : action === "REFUND_PAID_BY_PROVIDER"
          ? " This records money as paid based on the provider evidence you reviewed."
          : action === "REQUEST_REFUND"
            ? " These are refund requests. Finance must approve each request before a refund is sent."
            : action === "REISSUE_ACCESS"
              ? " Existing order links and sessions will be revoked, and a new link will be queued for each verified customer."
              : action === "REQUEST_PAYMENT"
                ? " A payment prompt will be requested for each confirmed customer. Payment remains pending until verified."
                : action === "DELETE_ORDER"
                  ? " Removed orders retain their payment, customer and audit history and can be restored."
                  : action === "CANCEL"
                    ? " Cancellation may release stock and open refund cases; it cannot be undone."
                    : action === "HAND_OVER"
                      ? " Handover moves stock out and may decline pending cancellation requests."
                      : "";
    if (
      !window.confirm(
        `Apply "${allowed.find((a) => a.value === action)?.label}" to ${targets.length} ${targets.length === 1 ? "order" : "orders"}?${excluded.length ? ` ${excluded.length} selected ${excluded.length === 1 ? "order is" : "orders are"} not included.` : ""} Each order is checked and processed separately.${consequence}`,
      )
    )
      return;
    const batch: Intent[] = targets
      .map((item): Intent => ({
        item,
        key: newIdempotencyKey(),
        endpoint:
          action === "CHECK_PAYMENT"
            ? `/staff/payments/${finance[item.id]!.subjectId}/reconcile`
            : action === "APPROVE_REFUND" || action === "REJECT_REFUND"
              ? `/staff/refunds/${finance[item.id]!.subjectId}/decision`
              : action === "CHECK_REFUND"
                ? `/staff/refunds/${finance[item.id]!.subjectId}/reconcile`
                : action === "REFUND_RECORDS_MATCH" ||
                    action === "REFUND_PAID_BY_PROVIDER"
                  ? `/staff/refunds/${finance[item.id]!.subjectId}/review-resolution`
                  : action === "REQUEST_REFUND"
                    ? "/staff/refunds"
                    : `/staff/orders/${item.id}/${action === "REQUEST_PAYMENT" ? "payment" : action === "REISSUE_ACCESS" ? "access-links" : "commands"}`,
        status: "pending",
        body:
          action === "CHECK_PAYMENT" || action === "CHECK_REFUND"
            ? { reason: finance[item.id]!.reason.trim() }
            : action === "APPROVE_REFUND" || action === "REJECT_REFUND"
              ? {
                  expectedVersion: item.financeRefunds.find(
                    (r) => r.id === finance[item.id]!.subjectId,
                  )!.version,
                  decision: action === "APPROVE_REFUND" ? "APPROVE" : "REJECT",
                  reason: finance[item.id]!.reason.trim(),
                }
              : action === "REFUND_RECORDS_MATCH" ||
                  action === "REFUND_PAID_BY_PROVIDER"
                ? {
                    expectedVersion: item.financeRefunds.find(
                      (r) => r.id === finance[item.id]!.subjectId,
                    )!.version,
                    outcome:
                      action === "REFUND_RECORDS_MATCH"
                        ? "AS_RECORDED"
                        : "PAID_BY_PROVIDER",
                    ...(action === "REFUND_PAID_BY_PROVIDER"
                      ? {
                          paidAmountRwf: Number(finance[item.id]!.paidAmount),
                          providerReference:
                            finance[item.id]!.providerReference.trim(),
                        }
                      : {}),
                    reason: finance[item.id]!.reason.trim(),
                  }
                : action === "REQUEST_PAYMENT"
                  ? {
                      expectedVersion: item.version,
                      expectedRevision: item.payment!.expectedRevision,
                      quoteId: item.payment!.quoteId,
                      acceptedTotalRwf: item.payment!.totalRwf,
                      payerPhone: payments[item.id]!.phone.trim(),
                      method: payments[item.id]!.method,
                      customerConfirmed: true,
                    }
                  : action === "REQUEST_REFUND"
                    ? {
                        orderId: item.id,
                        receiptId: refunds[item.id]!.receiptId,
                        amountRwf: Number(refunds[item.id]!.amount),
                        reason: reason.trim(),
                      }
                    : action === "REISSUE_ACCESS"
                      ? {
                          expectedVersion: item.version,
                          verificationCaseReference:
                            accessCases[item.id]!.trim(),
                          reason: reason.trim(),
                        }
                      : {
                          action,
                          expectedVersion: item.version,
                          reason: reason.trim(),
                          ...(action === "ASSIGN_RIDER" ||
                          action === "HAND_OVER"
                            ? { riderReference: rider.trim() }
                            : {}),
                          ...(timed ? { occurredAt: date.toISOString() } : {}),
                          ...(action === "CONFIRM_DELIVERY"
                            ? { confirmationReference: confirmation.trim() }
                            : {}),
                          ...(action === "RECORD_FAILED_ATTEMPT"
                            ? { custody }
                            : {}),
                          ...(action === "OVERRIDE_DELIVERY_FEE"
                            ? { deliveryRwf: Number(fee) }
                            : {}),
                          ...(action === "EDIT_RECIPIENT"
                            ? trimmed(recipients[item.id])
                            : {}),
                        },
      }))
      .concat(
        excluded.map((item): Intent => ({
          item,
          key: "",
          endpoint: "",
          body: {},
          status: "skipped",
          message: `Not included: ${ineligible[item.id]}`,
        })),
      );
    batchRef.current = true;
    setLocked(true);
    setIntents(batch);
    void run(batch);
  }
  const groups = [...new Set(allowed.map((a) => a.group))];
  const counts = {
    success: intents.filter((i) => i.status === "success").length,
    failed: intents.filter((i) => i.status === "failed").length,
    uncertain: intents.filter((i) => i.status === "uncertain").length,
    skipped: intents.filter((i) => i.status === "skipped").length,
    pending: intents.filter((i) => i.status === "pending").length,
  };
  return (
    <section className={styles.bulkPanel} aria-labelledby="bulk-title">
      <div className={styles.bulkHeader}>
        <h2 id="bulk-title">Bulk actions</h2>
        <p>
          {selected.length
            ? `${selected.length} ${selected.length === 1 ? "order" : "orders"} selected${action && excluded.length ? ` · ${targets.length} can take this action` : ""}`
            : "Choose an action, then select orders in the list. Each order is checked separately."}
        </p>
        {selected.length > 0 && !lock ? (
          <button
            type="button"
            className={styles.bulkLink}
            onClick={() => setSelected([])}
          >
            Clear selection
          </button>
        ) : null}
      </div>
      <form onSubmit={submit} noValidate>
        <fieldset disabled={lock}>
          <legend className="visually-hidden">Bulk action details</legend>
          <label>
            Action{" "}
            <select
              aria-label="Action"
              value={action}
              onChange={(e) => {
                setAction(e.target.value as Action | "");
                setError("");
                setFinance({});
                setPayments({});
                setAccessCases({});
                setRefunds({});
                setRecipients({});
                requested.current.clear();
              }}
            >
              <option value="">Choose an action</option>
              {groups.map((group) => (
                <optgroup key={group} label={group}>
                  {allowed
                    .filter((a) => a.group === group)
                    .map((a) => (
                      <option key={a.value} value={a.value}>
                        {a.label}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
          </label>
          {needsReason && (
            <label>
              Reason{" "}
              <input
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                required
                maxLength={500}
              />
            </label>
          )}
          {action && excluded.length > 0 && (
            <div className={styles.bulkExcluded}>
              <p>
                {excluded.length === 1
                  ? "1 selected order can’t take this action and will not be included:"
                  : `${excluded.length} selected orders can’t take this action and will not be included:`}
              </p>
              <ul>
                {excluded.map((item) => (
                  <li key={item.id}>
                    <Link href={`/staff/orders/${item.id}`}>
                      {item.reference}
                    </Link>
                    : {ineligible[item.id]}
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className={styles.bulkLink}
                onClick={() =>
                  setSelected(selected.filter((id) => !ineligible[id]))
                }
              >
                {excluded.length === 1
                  ? "Deselect this order"
                  : "Deselect these orders"}
              </button>
            </div>
          )}
          {financeAction && (
            <div className={styles.bulkRecipients}>
              <p>
                Review each record and its provider evidence separately.
                Approval can send money; a provider check is not confirmation of
                payment.
              </p>
              {targets.map((item) => {
                const value = finance[item.id] ?? {
                  subjectId: "",
                  reviewed: false,
                  paidAmount: "",
                  providerReference: "",
                  reason: "",
                };
                const update = (change: Partial<typeof value>) =>
                  setFinance((current) => ({
                    ...current,
                    [item.id]: { ...value, ...change },
                  }));
                const choices =
                  action === "CHECK_PAYMENT"
                    ? paymentChoices(item).map((a) => ({
                        id: a.id,
                        label: `${a.state} · ${a.flag ?? "no flag"} · ${new Date(a.createdAt).toLocaleString("en-GB", { timeZone: "Africa/Kigali" })} · ${a.id.slice(0, 8)}`,
                      }))
                    : refundChoices(action as Action, item).map((r) => ({
                        id: r.id,
                        label: `RWF ${r.amount.toLocaleString("en-US")} · ${r.state} · ${r.flag ?? "no flag"} · ${r.reason} · ${r.id.slice(0, 8)}`,
                      }));
                return (
                  <fieldset key={item.id}>
                    <legend>{item.reference}</legend>
                    {choices.length ? (
                      <>
                        <label>
                          Record
                          <select
                            aria-label={`Financial record for ${item.reference}`}
                            value={value.subjectId}
                            required
                            onChange={(e) =>
                              update({
                                subjectId: e.target.value,
                                reviewed: false,
                                paidAmount: "",
                                providerReference: "",
                              })
                            }
                          >
                            <option value="">Select record</option>
                            {choices.map((choice) => (
                              <option key={choice.id} value={choice.id}>
                                {choice.label}
                              </option>
                            ))}
                          </select>
                        </label>
                        {value.subjectId &&
                          action !== "CHECK_PAYMENT" &&
                          (() => {
                            const refund = item.financeRefunds.find(
                              (r) => r.id === value.subjectId,
                            );
                            if (!refund) return null;
                            return (
                              <div>
                                <p>
                                  Payment collected:{" "}
                                  {refund.collected === null
                                    ? "unavailable"
                                    : `RWF ${refund.collected.toLocaleString("en-US")}`}{" "}
                                  · Remaining refundable:{" "}
                                  {refund.remaining === null
                                    ? "unavailable"
                                    : `RWF ${refund.remaining.toLocaleString("en-US")}`}{" "}
                                  · Requests waiting: {refund.waiting}
                                </p>
                                {refund.paymentFlagged && (
                                  <p role="alert">
                                    Provider records for this payment differ
                                    from BeautyBOX records. Check the provider
                                    dashboard before refunding again.
                                  </p>
                                )}
                              </div>
                            );
                          })()}
                        {action === "REFUND_PAID_BY_PROVIDER" && (
                          <>
                            <label>
                              Amount paid (RWF)
                              <input
                                aria-label={`Amount paid for ${item.reference}`}
                                type="number"
                                min="1"
                                step="1"
                                required
                                value={value.paidAmount}
                                onChange={(e) =>
                                  update({ paidAmount: e.target.value })
                                }
                              />
                            </label>
                            <label>
                              Provider reference
                              <input
                                aria-label={`Provider reference for ${item.reference}`}
                                required
                                maxLength={200}
                                value={value.providerReference}
                                onChange={(e) =>
                                  update({
                                    providerReference: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </>
                        )}
                        <label>
                          Reason for this record
                          <input
                            aria-label={`Reason for ${item.reference}`}
                            required
                            maxLength={500}
                            value={value.reason}
                            onChange={(e) => update({ reason: e.target.value })}
                          />
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={value.reviewed}
                            onChange={(e) =>
                              update({ reviewed: e.target.checked })
                            }
                          />{" "}
                          I reviewed this record and the evidence required for
                          this action
                        </label>
                      </>
                    ) : (
                      <p>No eligible financial record for this action.</p>
                    )}
                  </fieldset>
                );
              })}
            </div>
          )}
          {action === "REQUEST_REFUND" && (
            <div className={styles.bulkRecipients}>
              <p>
                Choose a verified payment and amount for each order. Requests
                require finance approval; balances are rechecked by the server.
              </p>
              {targets.map((item) => {
                const value = refunds[item.id] ?? {
                  receiptId: "",
                  amount: "",
                };
                const update = (change: Partial<typeof value>) =>
                  setRefunds((current) => ({
                    ...current,
                    [item.id]: { ...value, ...change },
                  }));
                return (
                  <fieldset key={item.id}>
                    <legend>{item.reference}</legend>
                    {item.receipts.length ? (
                      <>
                        <label>
                          Verified payment
                          <select
                            aria-label={`Verified payment for ${item.reference}`}
                            value={value.receiptId}
                            required
                            onChange={(e) =>
                              update({ receiptId: e.target.value })
                            }
                          >
                            <option value="">Select payment</option>
                            {item.receipts.map((receipt) => (
                              <option key={receipt.id} value={receipt.id}>
                                {new Date(receipt.verifiedAt).toLocaleString(
                                  "en-GB",
                                  { timeZone: "Africa/Kigali" },
                                )}{" "}
                                · RWF{" "}
                                {receipt.remaining.toLocaleString("en-US")}{" "}
                                remaining
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Refund amount (RWF)
                          <input
                            aria-label={`Refund amount for ${item.reference}`}
                            type="number"
                            min="1"
                            step="1"
                            value={value.amount}
                            onChange={(e) => update({ amount: e.target.value })}
                            required
                          />
                        </label>
                      </>
                    ) : (
                      <p>No payment has a refundable balance.</p>
                    )}
                  </fieldset>
                );
              })}
            </div>
          )}
          {action === "REISSUE_ACCESS" && (
            <div className={styles.bulkRecipients}>
              <p>
                Verify each customer before reissuing. This revokes their
                earlier order links and sessions.
              </p>
              {targets.map((item) => (
                <label key={item.id}>
                  Verification case reference for {item.reference}
                  <input
                    aria-label={`Verification case reference for ${item.reference}`}
                    value={accessCases[item.id] ?? ""}
                    maxLength={120}
                    required
                    onChange={(e) =>
                      setAccessCases((current) => ({
                        ...current,
                        [item.id]: e.target.value,
                      }))
                    }
                  />
                </label>
              ))}
            </div>
          )}
          {action === "REQUEST_PAYMENT" && (
            <div className={styles.bulkRecipients}>
              <p>
                Confirm each customer number and amount separately. Customers
                approve prompts on their own phones; never ask for a PIN.
              </p>
              {targets.map((item) => {
                const value = payments[item.id] ?? {
                  phone: "",
                  method: "MTN_MOMO_RWA",
                  confirmed: false,
                };
                const update = (change: Partial<typeof value>) =>
                  setPayments((current) => ({
                    ...current,
                    [item.id]: { ...value, ...change },
                  }));
                return (
                  <fieldset key={item.id}>
                    <legend>{item.reference}</legend>
                    {item.payment ? (
                      <>
                        <p>
                          Amount: RWF{" "}
                          {item.payment.totalRwf.toLocaleString("en-US")}
                        </p>
                        <label>
                          Payment number
                          <input
                            aria-label={`Payment number for ${item.reference}`}
                            type="tel"
                            value={value.phone}
                            onChange={(e) => update({ phone: e.target.value })}
                            required
                          />
                        </label>
                        <label>
                          Network
                          <select
                            aria-label={`Network for ${item.reference}`}
                            value={value.method}
                            onChange={(e) => update({ method: e.target.value })}
                          >
                            <option value="MTN_MOMO_RWA">MTN MoMo</option>
                            <option value="AIRTEL_RWA">Airtel Money</option>
                          </select>
                        </label>
                        <label>
                          <input
                            type="checkbox"
                            checked={value.confirmed}
                            onChange={(e) =>
                              update({ confirmed: e.target.checked })
                            }
                          />{" "}
                          Customer requested this prompt and confirmed the
                          amount
                        </label>
                      </>
                    ) : (
                      <p>
                        This order has no current payable quote.{" "}
                        <Link href={`/staff/orders/${item.id}`}>
                          Open the order to get a new quote
                        </Link>
                        .
                      </p>
                    )}
                  </fieldset>
                );
              })}
            </div>
          )}
          {action === "EDIT_RECIPIENT" && (
            <div className={styles.bulkRecipients}>
              <p>
                Each order shows its current details. Change only what needs
                correcting; clearing an optional field removes it from the
                order.
              </p>
              {targets.map((item) => {
                const state = recipients[item.id];
                return (
                  <fieldset key={item.id}>
                    <legend>{item.reference}</legend>
                    {!state ? (
                      <p role="status">Loading current details…</p>
                    ) : state.status === "error" ? (
                      <p>
                        {state.message}{" "}
                        <Link href={`/staff/orders/${item.id}`}>
                          Open {item.reference}
                        </Link>
                      </p>
                    ) : (
                      RECIPIENT_FIELDS.map(([field, label, required]) => (
                        <label key={field}>
                          {label}
                          {required ? "" : " (optional)"}
                          <input
                            aria-label={`${label} for ${item.reference}`}
                            type={
                              field === "phone"
                                ? "tel"
                                : field === "email"
                                  ? "email"
                                  : "text"
                            }
                            value={state.value[field]}
                            required={required}
                            onChange={(e) =>
                              setRecipients((current) => {
                                const entry = current[item.id];
                                if (entry?.status !== "ready") return current;
                                return {
                                  ...current,
                                  [item.id]: {
                                    ...entry,
                                    value: {
                                      ...entry.value,
                                      [field]: e.target.value,
                                    },
                                  },
                                };
                              })
                            }
                          />
                        </label>
                      ))
                    )}
                  </fieldset>
                );
              })}
            </div>
          )}
          {(action === "ASSIGN_RIDER" || action === "HAND_OVER") && (
            <label>
              Rider reference{" "}
              <input
                value={rider}
                onChange={(e) => setRider(e.target.value)}
                required
                maxLength={120}
              />
            </label>
          )}
          {(action === "HAND_OVER" ||
            action === "CONFIRM_DELIVERY" ||
            action === "RECORD_FAILED_ATTEMPT") && (
            <label>
              When it happened{" "}
              <input
                type="datetime-local"
                value={when}
                onChange={(e) => setWhen(e.target.value)}
                required
              />
            </label>
          )}
          {action === "CONFIRM_DELIVERY" && (
            <label>
              Confirmation{" "}
              <input
                value={confirmation}
                onChange={(e) => setConfirmation(e.target.value)}
                maxLength={200}
              />
            </label>
          )}
          {action === "RECORD_FAILED_ATTEMPT" && (
            <label>
              Goods are now with{" "}
              <select
                value={custody}
                onChange={(e) => setCustody(e.target.value)}
              >
                <option value="RIDER">Rider</option>
                <option value="BEAUTYBOX">BeautyBOX</option>
                <option value="RECIPIENT">Recipient</option>
              </select>
            </label>
          )}
          {action === "OVERRIDE_DELIVERY_FEE" && (
            <label>
              Delivery fee (RWF){" "}
              <input
                type="number"
                min="1"
                max="1000000"
                value={fee}
                onChange={(e) => setFee(e.target.value)}
                required
              />
            </label>
          )}
          <div className={styles.bulkSubmit}>
            {error && (
              <p role="alert" className={styles.bulkError}>
                {error}
              </p>
            )}
            <button type="submit" className={styles.bulkApply}>
              {action && excluded.length
                ? `Apply to ${targets.length} of ${selected.length} selected`
                : `Apply to ${selected.length} selected`}
            </button>
          </div>
        </fieldset>
      </form>
      {intents.length > 0 && (
        <div className={styles.bulkResults} aria-live="polite">
          <h3>Results</h3>
          <p className={styles.bulkTally}>
            {[
              counts.pending ? `${counts.pending} waiting` : "",
              `${counts.success} done`,
              counts.failed ? `${counts.failed} rejected` : "",
              counts.uncertain ? `${counts.uncertain} unconfirmed` : "",
              counts.skipped ? `${counts.skipped} not included` : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <ul>
            {intents.map((i) => (
              <li key={i.item.id} data-status={i.status}>
                <Link href={`/staff/orders/${i.item.id}`}>
                  {i.item.reference}
                </Link>
                : {i.status === "pending" ? "Waiting" : i.message}
              </li>
            ))}
          </ul>
          {!busy && counts.failed > 0 && (
            <p>
              Rejected orders were not changed. Open each one to see its current
              state and act on it individually.
            </p>
          )}
          {unresolved && (
            <>
              <p role="status">
                Some outcomes are unconfirmed. Retry this same batch or check
                the affected records before starting another request.
              </p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void run(intents)}
              >
                Retry unconfirmed orders
              </button>
            </>
          )}
          {!busy && !unresolved && (
            <button type="button" onClick={reset}>
              Start another action
            </button>
          )}
        </div>
      )}
    </section>
  );
}
