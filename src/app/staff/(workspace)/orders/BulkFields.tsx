"use client";

import type { Dispatch, SetStateAction } from "react";
import Link from "next/link";
import {
  paymentChoices,
  refundChoices,
  type BulkAction,
} from "@/modules/orders/bulk-actions";
import {
  BULK_SPECS,
  EMPTY_FINANCE,
  EMPTY_PAYMENT,
  EMPTY_REFUND,
  RECIPIENT_FIELDS,
  type BulkForm,
  type BulkItem,
  type FinanceEntry,
  type PaymentEntry,
  type RefundEntry,
} from "@/modules/orders/bulk-requests";
import styles from "./orders.module.css";

type Props = {
  action: BulkAction;
  targets: BulkItem[];
  form: BulkForm;
  setForm: Dispatch<SetStateAction<BulkForm>>;
};

const kigali = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", { timeZone: "Africa/Kigali" });
const rwf = (amount: number) => `RWF ${amount.toLocaleString("en-US")}`;

/** The reason, shown before any per-order entries. */
export function ReasonField({ action, form, setForm }: Props) {
  if (!BULK_SPECS[action].shared.includes("reason")) return null;
  return (
    <label>
      Reason{" "}
      <input
        value={form.reason}
        onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
        required
        maxLength={500}
      />
    </label>
  );
}

/** Shared fields that follow the per-order entries. */
export function DetailFields({ action, form, setForm }: Props) {
  const shared = BULK_SPECS[action].shared;
  return (
    <>
      {shared.includes("rider") && (
        <label>
          Rider reference{" "}
          <input
            value={form.rider}
            onChange={(e) => setForm((f) => ({ ...f, rider: e.target.value }))}
            required
            maxLength={120}
          />
        </label>
      )}
      {shared.includes("when") && (
        <label>
          When it happened{" "}
          <input
            type="datetime-local"
            value={form.when}
            onChange={(e) => setForm((f) => ({ ...f, when: e.target.value }))}
            required
          />
        </label>
      )}
      {shared.includes("confirmation") && (
        <label>
          Confirmation{" "}
          <input
            value={form.confirmation}
            onChange={(e) =>
              setForm((f) => ({ ...f, confirmation: e.target.value }))
            }
            maxLength={200}
          />
        </label>
      )}
      {shared.includes("custody") && (
        <label>
          Goods are now with{" "}
          <select
            value={form.custody}
            onChange={(e) =>
              setForm((f) => ({ ...f, custody: e.target.value }))
            }
          >
            <option value="RIDER">Rider</option>
            <option value="BEAUTYBOX">BeautyBOX</option>
            <option value="RECIPIENT">Recipient</option>
          </select>
        </label>
      )}
      {shared.includes("fee") && (
        <label>
          Delivery fee (RWF){" "}
          <input
            type="number"
            min="1"
            max="1000000"
            value={form.fee}
            onChange={(e) => setForm((f) => ({ ...f, fee: e.target.value }))}
            required
          />
        </label>
      )}
    </>
  );
}

/** The entries each selected order needs for this action, if any. */
export function PerOrderFields(props: Props) {
  switch (BULK_SPECS[props.action].perOrder) {
    case "finance":
      return <FinanceFields {...props} />;
    case "refund":
      return <RefundFields {...props} />;
    case "access":
      return <AccessFields {...props} />;
    case "payment":
      return <PaymentFields {...props} />;
    case "recipient":
      return <RecipientFields {...props} />;
    default:
      return null;
  }
}

function FinanceFields({ action, targets, form, setForm }: Props) {
  return (
    <div className={styles.bulkRecipients}>
      <p>
        Review each record and its provider evidence separately. Approval can
        send money; a provider check is not confirmation of payment.
      </p>
      {targets.map((item) => {
        const value = form.finance[item.id] ?? EMPTY_FINANCE;
        const update = (change: Partial<FinanceEntry>) =>
          setForm((f) => ({
            ...f,
            finance: {
              ...f.finance,
              [item.id]: {
                ...(f.finance[item.id] ?? EMPTY_FINANCE),
                ...change,
              },
            },
          }));
        const choices =
          action === "CHECK_PAYMENT"
            ? paymentChoices(item).map((a) => ({
                id: a.id,
                label: `${a.state} · ${a.flag ?? "no flag"} · ${kigali(a.createdAt)} · ${a.id.slice(0, 8)}`,
              }))
            : refundChoices(action, item).map((r) => ({
                id: r.id,
                label: `${rwf(r.amount)} · ${r.state} · ${r.flag ?? "no flag"} · ${r.reason} · ${r.id.slice(0, 8)}`,
              }));
        const refund =
          value.subjectId && action !== "CHECK_PAYMENT"
            ? item.financeRefunds.find((r) => r.id === value.subjectId)
            : undefined;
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
                {refund && (
                  <div>
                    <p>
                      Payment collected:{" "}
                      {refund.collected === null
                        ? "unavailable"
                        : rwf(refund.collected)}{" "}
                      · Remaining refundable:{" "}
                      {refund.remaining === null
                        ? "unavailable"
                        : rwf(refund.remaining)}{" "}
                      · Requests waiting: {refund.waiting}
                    </p>
                    {refund.paymentFlagged && (
                      <p role="alert">
                        Provider records for this payment differ from BeautyBOX
                        records. Check the provider dashboard before refunding
                        again.
                      </p>
                    )}
                  </div>
                )}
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
                        onChange={(e) => update({ paidAmount: e.target.value })}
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
                          update({ providerReference: e.target.value })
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
                    onChange={(e) => update({ reviewed: e.target.checked })}
                  />{" "}
                  I reviewed this record and the evidence required for this
                  action
                </label>
              </>
            ) : (
              <p>No eligible financial record for this action.</p>
            )}
          </fieldset>
        );
      })}
    </div>
  );
}

function RefundFields({ targets, form, setForm }: Props) {
  return (
    <div className={styles.bulkRecipients}>
      <p>
        Choose a verified payment and amount for each order. Requests require
        finance approval; balances are rechecked by the server.
      </p>
      {targets.map((item) => {
        const value = form.refunds[item.id] ?? EMPTY_REFUND;
        const update = (change: Partial<RefundEntry>) =>
          setForm((f) => ({
            ...f,
            refunds: {
              ...f.refunds,
              [item.id]: { ...(f.refunds[item.id] ?? EMPTY_REFUND), ...change },
            },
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
                    onChange={(e) => update({ receiptId: e.target.value })}
                  >
                    <option value="">Select payment</option>
                    {item.receipts.map((receipt) => (
                      <option key={receipt.id} value={receipt.id}>
                        {kigali(receipt.verifiedAt)} · {rwf(receipt.remaining)}{" "}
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
  );
}

function AccessFields({ targets, form, setForm }: Props) {
  return (
    <div className={styles.bulkRecipients}>
      <p>
        Verify each customer before reissuing. This revokes their earlier order
        links and sessions.
      </p>
      {targets.map((item) => (
        <label key={item.id}>
          Verification case reference for {item.reference}
          <input
            aria-label={`Verification case reference for ${item.reference}`}
            value={form.accessCases[item.id] ?? ""}
            maxLength={120}
            required
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                accessCases: { ...f.accessCases, [item.id]: e.target.value },
              }))
            }
          />
        </label>
      ))}
    </div>
  );
}

function PaymentFields({ targets, form, setForm }: Props) {
  return (
    <div className={styles.bulkRecipients}>
      <p>
        Confirm each customer number and amount separately. Customers approve
        prompts on their own phones; never ask for a PIN.
      </p>
      {targets.map((item) => {
        const value = form.payments[item.id] ?? EMPTY_PAYMENT;
        const update = (change: Partial<PaymentEntry>) =>
          setForm((f) => ({
            ...f,
            payments: {
              ...f.payments,
              [item.id]: {
                ...(f.payments[item.id] ?? EMPTY_PAYMENT),
                ...change,
              },
            },
          }));
        return (
          <fieldset key={item.id}>
            <legend>{item.reference}</legend>
            {item.payment ? (
              <>
                <p>Amount: {rwf(item.payment.totalRwf)}</p>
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
                    onChange={(e) => update({ confirmed: e.target.checked })}
                  />{" "}
                  Customer requested this prompt and confirmed the amount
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
  );
}

function RecipientFields({ targets, form, setForm }: Props) {
  return (
    <div className={styles.bulkRecipients}>
      <p>
        Each order shows its current details. Change only what needs correcting;
        clearing an optional field removes it from the order.
      </p>
      {targets.map((item) => {
        const state = form.recipients[item.id];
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
                      setForm((f) => {
                        const current = f.recipients[item.id];
                        if (current?.status !== "ready") return f;
                        return {
                          ...f,
                          recipients: {
                            ...f.recipients,
                            [item.id]: {
                              ...current,
                              value: {
                                ...current.value,
                                [field]: e.target.value,
                              },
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
  );
}
