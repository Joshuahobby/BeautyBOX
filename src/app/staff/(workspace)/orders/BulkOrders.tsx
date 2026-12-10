"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { api, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import type { BulkAction as Action } from "@/modules/orders/bulk-actions";
import {
  BULK_SPECS,
  EMPTY_FORM,
  bulkFormError,
  bulkRequest,
  withoutOrderEntries,
  type BulkForm,
  type Recipient,
} from "@/modules/orders/bulk-requests";
import { DetailFields, PerOrderFields, ReasonField } from "./BulkFields";
import { useBulkSelection, type BulkItem as Item } from "./BulkSelection";
import styles from "./orders.module.css";

type Intent = {
  item: Item;
  body: Record<string, unknown>;
  key: string;
  endpoint: string;
  /** Shown when the server accepts this order. */
  success: string;
  status: "pending" | "success" | "failed" | "uncertain" | "skipped";
  message?: string;
};

/** The time used to refuse future timestamps; read outside render. */
function nowMs(): number {
  return Date.now();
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
  const [form, setForm] = useState<BulkForm>(EMPTY_FORM);
  // Recipient details are loaded per order only when a correction is being made, so
  // the queue itself never lists contact details (CC-11).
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
  const spec = action ? BULK_SPECS[action] : null;
  useEffect(() => {
    if (spec?.perOrder !== "recipient") return;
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
          setForm((f) => ({
            ...f,
            recipients: {
              ...f.recipients,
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
            },
          }));
        })
        .catch(() => {
          requested.current.delete(item.id);
          setForm((f) => ({
            ...f,
            recipients: {
              ...f.recipients,
              [item.id]: {
                status: "error",
                message:
                  "Current details could not be loaded. Open the order to correct them.",
              },
            },
          }));
        });
    }
  }, [spec, targets]);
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
  function chooseAction(next: Action | "") {
    setAction(next);
    setError("");
    setForm(withoutOrderEntries);
    requested.current.clear();
  }
  function reset() {
    setIntents([]);
    batchRef.current = false;
    setLocked(false);
    setSelected([]);
    setAction("");
    setForm(EMPTY_FORM);
    requested.current.clear();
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
        results[n] = { ...entry, status: "success", message: entry.success };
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
    if (!action || !spec) {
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
    const problem = bulkFormError(action, targets, form, nowMs());
    if (problem) {
      setError(problem);
      return;
    }
    const label = allowed.find((a) => a.value === action)?.label;
    const notIncluded = excluded.length
      ? ` ${excluded.length} selected ${excluded.length === 1 ? "order is" : "orders are"} not included.`
      : "";
    if (
      !window.confirm(
        `Apply "${label}" to ${targets.length} ${targets.length === 1 ? "order" : "orders"}?${notIncluded} Each order is checked and processed separately.${spec.consequence ? ` ${spec.consequence}` : ""}`,
      )
    )
      return;
    const batch: Intent[] = [
      ...targets.map((item): Intent => ({
        item,
        key: newIdempotencyKey(),
        ...bulkRequest(action, item, form),
        success: spec.success,
        status: "pending",
      })),
      ...excluded.map((item): Intent => ({
        item,
        key: "",
        endpoint: "",
        body: {},
        success: "",
        status: "skipped",
        message: `Not included: ${ineligible[item.id]}`,
      })),
    ];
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
  const fieldProps = action ? { action, targets, form, setForm } : null;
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
              onChange={(e) => chooseAction(e.target.value as Action | "")}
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
          {fieldProps && <ReasonField {...fieldProps} />}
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
          {fieldProps && <PerOrderFields {...fieldProps} />}
          {fieldProps && <DetailFields {...fieldProps} />}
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
