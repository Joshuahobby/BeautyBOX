"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { PUBLICATION_CHECK_ACTION } from "@/components/staff/labels";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import styles from "@/components/staff/Staff.module.css";

type BulkResult = {
  productId: string;
  ok: boolean;
  publishState?: string;
  code?: string;
  message?: string;
  fieldErrors?: { field: string; message: string }[];
};

type Action = "PUBLISH" | "ARCHIVE";

const SELECTOR = 'input[name="productIds"]';

/** The product checkboxes on the page, which the server renders in the table. */
function boxes(): HTMLInputElement[] {
  return Array.from(document.querySelectorAll<HTMLInputElement>(SELECTOR));
}

/** Selects or clears every product on this page. */
export function SelectAllProducts() {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const sync = () => {
      const all = boxes();
      const checked = all.filter((b) => b.checked).length;
      if (!ref.current) return;
      ref.current.checked = all.length > 0 && checked === all.length;
      ref.current.indeterminate = checked > 0 && checked < all.length;
    };
    sync();
    document.addEventListener("change", sync);
    return () => document.removeEventListener("change", sync);
  }, []);
  return (
    <label className={styles.checkTarget}>
      <input
        ref={ref}
        type="checkbox"
        aria-label="Select all products on this page"
        onChange={(e) => {
          for (const b of boxes()) b.checked = e.target.checked;
          // Let the bulk bar recount; a programmatic change fires no event of its own.
          document.dispatchEvent(new Event("change"));
        }}
      />
    </label>
  );
}

/** Why a product was not changed, in words staff can act on. */
function failureText(r: BulkResult): string {
  if (r.code === "PUBLICATION_BLOCKED" && r.fieldErrors?.length) {
    return r.fieldErrors
      .map((f) => PUBLICATION_CHECK_ACTION[f.message] ?? f.message)
      .join(" ");
  }
  return r.message ?? "It could not be changed.";
}

export function BulkActionBar({
  products,
}: {
  products: { id: string; title: string }[];
}) {
  const router = useRouter();
  const [action, setAction] = useState<Action>("PUBLISH");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    tone: "success" | "warning" | "danger";
    text: string;
  } | null>(null);
  const [failures, setFailures] = useState<
    { id: string; title: string; text: string }[]
  >([]);
  const [selected, setSelected] = useState(0);
  const titles = new Map(products.map((p) => [p.id, p.title]));
  const ids = products.map((p) => p.id).join(",");

  // The checkboxes are server-rendered, outside this form, so count them from the page.
  useEffect(() => {
    const onPage = new Set(ids.split(","));
    const sync = () =>
      setSelected(
        boxes().filter((b) => b.checked && onPage.has(b.value)).length,
      );
    sync();
    document.addEventListener("change", sync);
    return () => document.removeEventListener("change", sync);
  }, [ids]);

  const checkedIds = () =>
    boxes()
      .filter((b) => b.checked && titles.has(b.value))
      .map((b) => b.value);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setMessage(null);
    setFailures([]);
    const chosen = checkedIds();
    if (chosen.length === 0)
      return setMessage({
        tone: "warning",
        text: "Select at least one product.",
      });
    if (!reason.trim())
      return setMessage({
        tone: "warning",
        text: "Give a reason. It is recorded in the audit trail.",
      });
    setBusy(true);
    try {
      const body = await api<{ results: BulkResult[] }>(
        "/staff/products/bulk-action",
        {
          method: "POST",
          idempotencyKey: newIdempotencyKey(),
          body: { productIds: chosen, action, reason: reason.trim() },
        },
      );
      const ok = body.results.filter((r) => r.ok).length;
      const failed = body.results.filter((r) => !r.ok);
      const verb = action === "PUBLISH" ? "published" : "archived";
      const noun = (n: number) => `${n} ${n === 1 ? "product" : "products"}`;
      setMessage(
        failed.length === 0
          ? { tone: "success", text: `${noun(ok)} ${verb}.` }
          : {
              tone: "warning",
              text:
                ok > 0
                  ? `${noun(ok)} ${verb}. ${noun(failed.length)} not changed:`
                  : `No products ${verb}. ${noun(failed.length)} not changed:`,
            },
      );
      setFailures(
        failed.map((r) => ({
          id: r.productId,
          title: titles.get(r.productId) ?? "Product",
          text: failureText(r),
        })),
      );
      // Keep the products that failed selected, so they can be fixed and tried again.
      const failedIds = new Set(failed.map((r) => r.productId));
      for (const b of boxes()) b.checked = failedIds.has(b.value);
      document.dispatchEvent(new Event("change"));
      if (ok > 0) {
        setReason("");
        router.refresh();
      }
    } catch (error) {
      const err = error instanceof ApiError ? error : null;
      setMessage({
        tone:
          err && err.status >= 400 && err.status < 500 ? "danger" : "warning",
        text:
          err?.message ??
          "We couldn't reach BeautyBOX. Check your connection, reload the page and check the statuses before trying again.",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className={styles.stack}
      aria-label="Change selected products"
    >
      {message ? (
        <Notice
          tone={message.tone}
          title={message.text}
          role={message.tone === "danger" ? "alert" : "status"}
        >
          {failures.length > 0 ? (
            <ul className="u-m-0 u-indent">
              {failures.map((f) => (
                <li key={f.id}>
                  <strong>{f.title}</strong>: {f.text}
                </li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : null}
      {products.length > 0 ? (
        <fieldset className={styles.bulkBar} disabled={busy}>
          <legend className="visually-hidden">Change selected products</legend>
          <span className={styles.bulkCount} aria-live="polite">
            {selected} of {products.length} selected on this page
          </span>
          <div className={styles.filterField}>
            <label htmlFor="bulk-action" className="label-text">
              Action
            </label>
            <select
              id="bulk-action"
              className={styles.selectCompact}
              value={action}
              onChange={(e) => setAction(e.target.value as Action)}
            >
              <option value="PUBLISH">Publish (checks must pass)</option>
              <option value="ARCHIVE">Archive (leaves the shop)</option>
            </select>
          </div>
          <div className={styles.filterField}>
            <label htmlFor="bulk-reason" className="label-text">
              Reason (recorded in the audit trail)
            </label>
            <input
              id="bulk-reason"
              value={reason}
              maxLength={500}
              onChange={(e) => setReason(e.target.value)}
              className={styles.filterInput}
              autoComplete="off"
            />
          </div>
          <div className={styles.filterActions}>
            <Button
              type="submit"
              variant={action === "ARCHIVE" ? "secondary" : "primary"}
              busy={busy}
              disabled={!reason.trim() || selected === 0}
            >
              {action === "PUBLISH" ? "Publish selected" : "Archive selected"}
            </Button>
          </div>
        </fieldset>
      ) : null}
    </form>
  );
}
