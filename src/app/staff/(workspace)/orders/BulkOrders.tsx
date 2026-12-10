"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import styles from "./orders.module.css";

type Item = {
  id: string;
  reference: string;
  version: number;
  payment: {
    expectedRevision: number;
    quoteId: string;
    totalRwf: number;
  } | null;
  receipts: { id: string; remaining: number; verifiedAt: string }[];
  financeRefunds: {
    id: string;
    version: number;
    amount: number;
    state: string;
    flag: string | null;
    reason: string;
    collected: number | null;
    remaining: number | null;
    waiting: number;
    paymentFlagged: boolean;
  }[];
  financeAttempts: {
    id: string;
    state: string;
    flag: string | null;
    createdAt: string;
  }[];
};
type Action =
  | "START_PREPARATION"
  | "ASSIGN_RIDER"
  | "HAND_OVER"
  | "CONFIRM_DELIVERY"
  | "RECORD_FAILED_ATTEMPT"
  | "CANCEL"
  | "HOLD"
  | "EDIT_RECIPIENT"
  | "REQUEST_PAYMENT"
  | "REISSUE_ACCESS"
  | "REQUEST_REFUND"
  | "APPROVE_REFUND"
  | "REJECT_REFUND"
  | "CHECK_REFUND"
  | "CHECK_PAYMENT"
  | "REFUND_RECORDS_MATCH"
  | "REFUND_PAID_BY_PROVIDER"
  | "DELETE_ORDER"
  | "RESTORE_ORDER"
  | "OVERRIDE_DELIVERY_FEE";
type Intent = {
  item: Item;
  body: Record<string, unknown>;
  key: string;
  endpoint: string;
  status: "pending" | "success" | "failed" | "uncertain";
  message?: string;
};
const actions: {
  value: Action;
  label: string;
  capability:
    | "fulfillment"
    | "cancel"
    | "delivery"
    | "delete"
    | "payment"
    | "access"
    | "refund"
    | "approve"
    | "reconcile";
}[] = [
  {
    value: "START_PREPARATION",
    label: "Start or resume preparation",
    capability: "fulfillment",
  },
  { value: "ASSIGN_RIDER", label: "Assign rider", capability: "fulfillment" },
  { value: "HAND_OVER", label: "Record handover", capability: "fulfillment" },
  {
    value: "CONFIRM_DELIVERY",
    label: "Confirm delivery",
    capability: "fulfillment",
  },
  {
    value: "RECORD_FAILED_ATTEMPT",
    label: "Record failed delivery",
    capability: "fulfillment",
  },
  { value: "HOLD", label: "Put on hold", capability: "fulfillment" },
  {
    value: "REQUEST_PAYMENT",
    label: "Request customer payments",
    capability: "payment",
  },
  {
    value: "REISSUE_ACCESS",
    label: "Reissue private order links",
    capability: "access",
  },
  { value: "REQUEST_REFUND", label: "Request refunds", capability: "refund" },
  {
    value: "APPROVE_REFUND",
    label: "Approve refund requests",
    capability: "approve",
  },
  {
    value: "REJECT_REFUND",
    label: "Reject refund requests",
    capability: "approve",
  },
  {
    value: "CHECK_REFUND",
    label: "Check refund status",
    capability: "reconcile",
  },
  {
    value: "CHECK_PAYMENT",
    label: "Check payment status",
    capability: "reconcile",
  },
  {
    value: "REFUND_RECORDS_MATCH",
    label: "Resolve refund: records match",
    capability: "approve",
  },
  {
    value: "REFUND_PAID_BY_PROVIDER",
    label: "Resolve refund: paid by provider",
    capability: "approve",
  },
  {
    value: "EDIT_RECIPIENT",
    label: "Edit recipients",
    capability: "fulfillment",
  },
  { value: "CANCEL", label: "Cancel orders", capability: "cancel" },
  {
    value: "DELETE_ORDER",
    label: "Remove closed orders",
    capability: "delete",
  },
  {
    value: "RESTORE_ORDER",
    label: "Restore removed orders",
    capability: "delete",
  },
  {
    value: "OVERRIDE_DELIVERY_FEE",
    label: "Override delivery fee",
    capability: "delivery",
  },
];

/** Each order is independently authorized and committed by the existing command endpoint. */
export function BulkOrders({
  items,
  permissions,
  archived,
}: {
  items: Item[];
  permissions: {
    fulfillment: boolean;
    cancel: boolean;
    delivery: boolean;
    delete: boolean;
    payment: boolean;
    access: boolean;
    refund: boolean;
    approve: boolean;
    reconcile: boolean;
  };
  archived: boolean;
}) {
  const router = useRouter();
  const allowed = actions.filter(
    (a) =>
      permissions[a.capability] &&
      (archived ? a.value === "RESTORE_ORDER" : a.value !== "RESTORE_ORDER"),
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [action, setAction] = useState<Action>(
    allowed[0]?.value ?? "START_PREPARATION",
  );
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
  const [recipients, setRecipients] = useState<
    Record<
      string,
      {
        name: string;
        phone: string;
        email: string;
        landmark: string;
        instructions: string;
      }
    >
  >({});
  const [intents, setIntents] = useState<Intent[]>([]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const batchRef = useRef(false);
  const [error, setError] = useState("");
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
  const financeAction = [
    "APPROVE_REFUND",
    "REJECT_REFUND",
    "CHECK_REFUND",
    "CHECK_PAYMENT",
    "REFUND_RECORDS_MATCH",
    "REFUND_PAID_BY_PROVIDER",
  ].includes(action);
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
    if (
      !selected.length ||
      (action !== "REQUEST_PAYMENT" && !financeAction && !reason.trim())
    ) {
      setError("Select orders and enter a reason.");
      return;
    }
    if (
      financeAction &&
      selected.some((id) => {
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
      selected.some((id) => {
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
      selected.some((id) => !accessCases[id]?.trim())
    ) {
      setError("Enter a verification case reference for each selected order.");
      return;
    }
    if (
      action === "REQUEST_PAYMENT" &&
      selected.some(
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
    if (
      action === "EDIT_RECIPIENT" &&
      selected.some(
        (id) => !recipients[id]?.name.trim() || !recipients[id]?.phone.trim(),
      )
    ) {
      setError("Enter a recipient name and phone for each selected order.");
      return;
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
    if (
      timed &&
      (!when ||
        Number.isNaN(date.getTime()) ||
        date.getTime() > Date.now() + 300000)
    ) {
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
        `Apply ${actions.find((a) => a.value === action)?.label} to ${selected.length} selected orders? Each order is checked and processed separately.${consequence}`,
      )
    )
      return;
    const batch: Intent[] = items
      .filter((i) => selected.includes(i.id))
      .map((item) => ({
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
                            ? recipients[item.id]
                            : {}),
                        },
      }));
    batchRef.current = true;
    setIntents(batch);
    void run(batch);
  }
  return (
    <details className={styles.bulkPanel}>
      <summary>Bulk actions</summary>
      <p>
        Select orders on this page. Each order is checked separately; some may
        be rejected.
      </p>
      <form onSubmit={submit}>
        <fieldset disabled={lock}>
          <legend>Select orders</legend>
          <button
            type="button"
            onClick={() =>
              setSelected(
                selected.length === items.length ? [] : items.map((i) => i.id),
              )
            }
          >
            {selected.length === items.length
              ? "Clear selection"
              : "Select all on this page"}
          </button>
          <div className={styles.bulkChoices}>
            {items.map((item) => (
              <label key={item.id}>
                <input
                  type="checkbox"
                  checked={selected.includes(item.id)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked
                        ? [...selected, item.id]
                        : selected.filter((id) => id !== item.id),
                    )
                  }
                />{" "}
                {item.reference}
              </label>
            ))}
          </div>
          <label>
            Action{" "}
            <select
              aria-label="Action"
              value={action}
              onChange={(e) => {
                setAction(e.target.value as Action);
                setFinance({});
                setPayments({});
                setAccessCases({});
                setRefunds({});
                setRecipients({});
              }}
            >
              {allowed.map((a) => (
                <option key={a.value} value={a.value}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          {action !== "REQUEST_PAYMENT" && !financeAction && (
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
          {[
            "APPROVE_REFUND",
            "REJECT_REFUND",
            "CHECK_REFUND",
            "CHECK_PAYMENT",
            "REFUND_RECORDS_MATCH",
            "REFUND_PAID_BY_PROVIDER",
          ].includes(action) && (
            <div className={styles.bulkRecipients}>
              <p>
                Review each record and its provider evidence separately.
                Approval can send money; a provider check is not confirmation of
                payment.
              </p>
              {items
                .filter((item) => selected.includes(item.id))
                .map((item) => {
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
                      ? item.financeAttempts
                          .filter(
                            (a) =>
                              ["CREATED", "PENDING"].includes(a.state) ||
                              a.flag,
                          )
                          .map((a) => ({
                            id: a.id,
                            label: `${a.state} · ${a.flag ?? "no flag"} · ${new Date(a.createdAt).toLocaleString("en-GB", { timeZone: "Africa/Kigali" })} · ${a.id.slice(0, 8)}`,
                          }))
                      : item.financeRefunds
                          .filter((r) =>
                            action === "APPROVE_REFUND" ||
                            action === "REJECT_REFUND"
                              ? r.state === "REQUESTED"
                              : action === "CHECK_REFUND"
                                ? ["SUBMITTED", "PENDING"].includes(r.state)
                                : r.flag === "NEEDS_REVIEW" &&
                                  (action !== "REFUND_PAID_BY_PROVIDER" ||
                                    r.state === "FAILED"),
                          )
                          .map((r) => ({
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
                              onChange={(e) =>
                                update({ reason: e.target.value })
                              }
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
              {items
                .filter((item) => selected.includes(item.id))
                .map((item) => {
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
                              onChange={(e) =>
                                update({ amount: e.target.value })
                              }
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
              {items
                .filter((item) => selected.includes(item.id))
                .map((item) => (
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
              {items
                .filter((item) => selected.includes(item.id))
                .map((item) => {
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
                              onChange={(e) =>
                                update({ phone: e.target.value })
                              }
                              required
                            />
                          </label>
                          <label>
                            Network
                            <select
                              aria-label={`Network for ${item.reference}`}
                              value={value.method}
                              onChange={(e) =>
                                update({ method: e.target.value })
                              }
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
                          This order has no current payable quote. Open the
                          order to review it.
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
                Enter details separately for each order. Empty optional fields
                clear the saved values.
              </p>
              {items
                .filter((item) => selected.includes(item.id))
                .map((item) => {
                  const value = recipients[item.id] ?? {
                    name: "",
                    phone: "",
                    email: "",
                    landmark: "",
                    instructions: "",
                  };
                  return (
                    <fieldset key={item.id}>
                      <legend>{item.reference}</legend>
                      {(
                        [
                          ["name", "Recipient name", true],
                          ["phone", "Delivery phone", true],
                          ["email", "E-mail", false],
                          ["landmark", "Landmark", false],
                          ["instructions", "Delivery instructions", false],
                        ] as const
                      ).map(([field, label, required]) => (
                        <label key={field}>
                          {label}
                          <input
                            aria-label={`${label} for ${item.reference}`}
                            value={value[field]}
                            required={required}
                            onChange={(e) =>
                              setRecipients((current) => ({
                                ...current,
                                [item.id]: {
                                  ...value,
                                  [field]: e.target.value,
                                },
                              }))
                            }
                          />
                        </label>
                      ))}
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
          <button type="submit">Apply to {selected.length} selected</button>
        </fieldset>
      </form>
      {error && <p role="alert">{error}</p>}
      {intents.length > 0 && (
        <div aria-live="polite">
          <h3>Results</h3>
          <ul>
            {intents.map((i) => (
              <li key={i.item.id}>
                {i.item.reference}:{" "}
                {i.status === "pending" ? "Waiting" : i.message}
              </li>
            ))}
          </ul>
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
            <button
              type="button"
              onClick={() => {
                setIntents([]);
                batchRef.current = false;
                setSelected([]);
                setRecipients({});
                setPayments({});
                setAccessCases({});
                setRefunds({});
                setFinance({});
                router.refresh();
              }}
            >
              Start another action
            </button>
          )}
        </div>
      )}
    </details>
  );
}
