"use client";

import { useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { AlertCircle } from "lucide-react";
import { focusSoon } from "@/components/account/CodeField";
import { Outcome } from "@/components/account/Outcome";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { messages } from "@/messages";
import type { ReportReason } from "@/modules/reviews/public";
import styles from "./Reviews.module.css";

const reasons = (of: "product" | "shop"): [ReportReason, string][] => [
  ["NOT_ABOUT_PRODUCT", `Not about this ${of}`],
  ["OFFENSIVE", "Offensive"],
  ["PRIVATE_INFORMATION", "Private information"],
  ["LOOKS_FAKE", "Looks fake"],
  ["OTHER", "Something else"],
];

/** Puts a review in front of staff. Anybody can, without signing in; it hides nothing by itself. */
export function ReportReviewDialog({
  of,
  reviewId,
  onClose,
  onCloseFocus,
}: {
  of: "product" | "shop";
  reviewId: string;
  onClose: () => void;
  onCloseFocus: () => void;
}) {
  const [reason, setReason] = useState<ReportReason | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [received, setReceived] = useState(false);
  const sent = useRef<{ key: string; reason: ReportReason } | null>(null);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    if (!reason) {
      setMissing(true);
      return focusSoon("report-NOT_ABOUT_PRODUCT");
    }
    setBusy(true);
    setError(null);
    // The same report again after no answer, with the same key.
    if (sent.current?.reason !== reason) sent.current = { key: newIdempotencyKey(), reason };
    try {
      await api(`/reviews/${reviewId}/reports`, { method: "POST", body: { reason }, idempotencyKey: sent.current.key });
      setReceived(true);
    } catch (e) {
      if (isDefiniteRejection(e)) sent.current = null;
      if (e instanceof ApiError && e.status === 404) setError("This review is no longer shown.");
      else setError(e instanceof ApiError ? e.message : messages.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => (open ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          className={styles.dialog}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseFocus();
          }}
        >
          <Dialog.Title className="section-title">Report this review</Dialog.Title>
          {received ? (
            <>
              <Outcome>
                <Notice tone="success" role="status" title="Thank you. Our team will look at it." />
              </Outcome>
              <div className={styles.actions}>
                <Dialog.Close asChild>
                  <Button variant="secondary">Close</Button>
                </Dialog.Close>
              </div>
            </>
          ) : (
            <form className={styles.form} onSubmit={send} noValidate>
              <fieldset
                className={styles.reasons}
                aria-describedby={missing ? "report-error" : undefined}
              >
                <legend className={styles.label}>What is wrong with it?</legend>
                {reasons(of).map(([value, label]) => (
                  <label key={value}>
                    <input
                      type="radio"
                      id={`report-${value}`}
                      name="reason"
                      value={value}
                      checked={reason === value}
                      onChange={() => {
                        setReason(value);
                        setMissing(false);
                      }}
                    />
                    <span>{label}</span>
                  </label>
                ))}
                {missing ? (
                  <p id="report-error" className={styles.error}>
                    <AlertCircle size={16} aria-hidden="true" />
                    Choose a reason.
                  </p>
                ) : null}
              </fieldset>
              {error ? <Notice tone="danger" role="alert" title={error} /> : null}
              <div className={styles.actions}>
                <Button type="submit" busy={busy} busyLabel="Sending">
                  Send report
                </Button>
                <Dialog.Close asChild>
                  <Button variant="secondary">Cancel</Button>
                </Dialog.Close>
              </div>
            </form>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
