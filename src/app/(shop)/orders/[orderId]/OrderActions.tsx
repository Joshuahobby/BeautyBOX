"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertDialog, Dialog } from "radix-ui";
import { CircleAlert } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { shopperChoiceCopy, shopperChoiceOutcome } from "@/components/shop/marketplace";
import { messages } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import styles from "./order.module.css";

/** Customer cancellation REQUEST (not a decision): staff review it against dispatch. */
export function RequestCancellation({ orderId, version }: { orderId: string; version: number }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!reason.trim()) {
      setFieldError("Tell us why you want to cancel.");
      return;
    }
    setBusy(true);
    setError(null);
    setFieldError(null);
    key.current ??= newIdempotencyKey();
    try {
      await api(`/orders/${orderId}/cancellation-requests`, { method: "POST", idempotencyKey: key.current, body: { expectedVersion: version, reason: reason.trim() } });
      key.current = null;
      setOpen(false);
      router.refresh();
    } catch (e) {
      // Keep the same key only when the request may not have arrived (network error).
      if (!(e instanceof ApiError) || e.status !== 0) key.current = null;
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT") {
        // Load the current order (and its version) behind the dialog; the typed reason stays.
        router.refresh();
        setError(messages.order.cancelChanged);
      } else {
        setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setReason("");
          setError(null);
          setFieldError(null);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button variant="secondary">{messages.order.cancelButton}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content aria-modal="true" className={styles.dialog} aria-describedby="cancel-body">
          <Dialog.Title className="section-title">{messages.order.cancelTitle}</Dialog.Title>
          <p id="cancel-body">{messages.order.cancelBody}</p>
          <form className="stack-4" onSubmit={submit} noValidate>
            <TextAreaField id="cancel-reason" label={messages.order.cancelReason} rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} error={fieldError} />
            {error ? <Notice tone="danger" title={error} role="alert" /> : null}
            <div className={styles.actions}>
              <Button type="submit" busy={busy}>
                {messages.order.cancelSubmit}
              </Button>
              <Dialog.Close asChild>
                <Button variant="secondary">{messages.order.cancelKeep}</Button>
              </Dialog.Close>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** CC-08: one-time private link for the buyer to open this order on another device. */
export function PrivateLink({ orderId }: { orderId: string }) {
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ url: string }>(`/orders/${orderId}/access-link`, { method: "POST" });
      setUrl(result.url);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          // The link is shown once; closing forgets it.
          setUrl(null);
          setCopied(false);
          setError(null);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button variant="quiet">{messages.order.linkButton}</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content aria-modal="true" className={styles.dialog} aria-describedby="link-body">
          <Dialog.Title className="section-title">{messages.order.linkTitle}</Dialog.Title>
          <p id="link-body">{messages.order.linkBody}</p>
          {url ? (
            <>
              <p className={styles.linkBox} aria-label="Private link">
                {url}
              </p>
              <div className={styles.actions}>
                <Button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(url);
                      setCopied(true);
                    } catch {
                      setCopied(false);
                    }
                  }}
                >
                  {messages.order.linkCopy}
                </Button>
                <Dialog.Close asChild>
                  <Button variant="secondary">{messages.order.close}</Button>
                </Dialog.Close>
              </div>
              <p role="status" aria-live="polite" className="label-text">
                {copied ? messages.order.linkCopied : ""}
              </p>
            </>
          ) : (
            <div className={styles.actions}>
              <Button busy={busy} onClick={() => void create()}>
                {messages.order.linkCreate}
              </Button>
              <Dialog.Close asChild>
                <Button variant="secondary">{messages.order.close}</Button>
              </Dialog.Close>
            </div>
          )}
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type ChoiceAnswer = "DELIVER_REMAINING" | "CANCEL_REST";

/**
 * The shopper's choice after a shop cancelled the larger part of the order (F1, DR-186 and
 * DR-190): have the remaining items delivered, or cancel the rest. Cancelling is confirmed first.
 * Once the choice is made, or its deadline has passed, the same place says what happened.
 */
export function ShopperChoice({
  orderId,
  version,
  choice,
}: {
  orderId: string;
  version: number;
  choice: { state: string; deadlineAt: string | null; remainingProductsRwf: number; cancelledShopNames: string[] };
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<ChoiceAnswer | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const keys = useRef<Record<ChoiceAnswer, string | null>>({ DELIVER_REMAINING: null, CANCEL_REST: null });
  const lock = useRef(false);
  const answered = useRef(false);
  const outcomeRef = useRef<HTMLDivElement>(null);
  const copy = shopperChoiceCopy(choice, formatRwf);
  const outcome = shopperChoiceOutcome(choice.state);

  // The buttons leave the page once the answer is saved: move focus to what replaced them.
  useEffect(() => {
    if (answered.current && outcome) outcomeRef.current?.focus();
  }, [outcome]);

  async function answer(next: ChoiceAnswer) {
    if (lock.current) return;
    lock.current = true;
    setBusy(next);
    setError(null);
    keys.current[next] ??= newIdempotencyKey();
    try {
      await api(`/orders/${orderId}/choice`, { method: "POST", idempotencyKey: keys.current[next], body: { expectedVersion: version, choice: next } });
      keys.current[next] = null;
      answered.current = true;
      setConfirming(false);
      router.refresh();
    } catch (e) {
      const unsent = e instanceof ApiError && e.status === 0;
      // Keep the same key only when the request may not have arrived (network error).
      if (!unsent) keys.current[next] = null;
      setConfirming(false);
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT") {
        router.refresh();
        setError(copy.changed);
      } else {
        setError(e instanceof ApiError && !unsent ? e.message : copy.failed);
      }
    } finally {
      setBusy(null);
      lock.current = false;
    }
  }

  if (choice.state !== "PENDING") {
    if (!outcome) return null;
    return (
      <div ref={outcomeRef} tabIndex={-1} className={styles.choiceOutcome}>
        <Notice tone="info" title={outcome} role="status" />
      </div>
    );
  }

  return (
    <section className={styles.choiceCard} aria-labelledby="shopper-choice-title">
      <h2 id="shopper-choice-title" className={styles.choiceTitle}>
        <CircleAlert size={22} aria-hidden="true" />
        <span>{copy.title}</span>
      </h2>
      <p>{copy.cancelled}</p>
      <p className="tabular">{copy.remaining}</p>
      <p className={styles.choiceDeadline + " tabular"}>{copy.deadline}</p>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      <div className={styles.choiceActions}>
        <Button busy={busy === "DELIVER_REMAINING"} disabled={busy !== null} onClick={() => void answer("DELIVER_REMAINING")}>
          {copy.deliver}
        </Button>
        <Button variant="secondary" disabled={busy !== null} onClick={() => setConfirming(true)}>
          {copy.cancel}
        </Button>
      </div>
      <AlertDialog.Root
        open={confirming}
        onOpenChange={(next) => {
          // Stays open while the answer is being saved.
          if (busy === null) setConfirming(next);
        }}
      >
        <AlertDialog.Portal>
          <AlertDialog.Overlay className={styles.dialogOverlay} />
          <AlertDialog.Content className={styles.dialog}>
            <AlertDialog.Title className="section-title">{copy.confirmTitle}</AlertDialog.Title>
            <AlertDialog.Description className="tabular">{copy.confirmBody}</AlertDialog.Description>
            <div className={styles.actions}>
              <AlertDialog.Cancel asChild>
                <Button variant="secondary" disabled={busy !== null}>
                  {copy.confirmKeep}
                </Button>
              </AlertDialog.Cancel>
              <Button busy={busy === "CANCEL_REST"} disabled={busy !== null} onClick={() => void answer("CANCEL_REST")}>
                {copy.confirmCancel}
              </Button>
            </div>
          </AlertDialog.Content>
        </AlertDialog.Portal>
      </AlertDialog.Root>
    </section>
  );
}
