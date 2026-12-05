"use client";

import { useRef, useState } from "react";
import { AlertDialog } from "radix-ui";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { ApiError } from "@/lib/api-client";
import { messages } from "@/messages";
import { useCart } from "./CartProvider";
import styles from "./ClearCartButton.module.css";

/** A deliberate, version-bound destructive action shared by the page and side cart. */
export function ClearCartButton({ disabled = false }: { disabled?: boolean }) {
  const { cart, clearCart, announce } = useCart();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const snapshot = useRef<{ id: string; version: number } | null>(null);
  const sending = useRef(false);

  async function confirmClear() {
    if (sending.current || disabled || !cart || cart.paymentPending) return;
    if (
      snapshot.current?.id !== cart.id ||
      snapshot.current?.version !== cart.version
    ) {
      setError(messages.cart.clearCartChanged);
      return;
    }
    sending.current = true;
    setBusy(true);
    setError(null);
    try {
      await clearCart(snapshot.current.version);
      announce(messages.cart.cleared);
      setOpen(false);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : messages.errors.generic);
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (sending.current) return;
        if (next && cart)
          snapshot.current = { id: cart.id, version: cart.version };
        setError(null);
        setOpen(next);
      }}
    >
      <AlertDialog.Trigger asChild>
        <Button
          variant="quiet"
          disabled={disabled || !cart || cart.paymentPending}
          aria-label={messages.cart.clearCartLabel}
        >
          <Trash2 size={16} aria-hidden="true" /> {messages.cart.clearCart}
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={styles.overlay} />
        <AlertDialog.Content
          className={styles.panel}
          onEscapeKeyDown={(event) => {
            // Do not let Escape close the underlying header cart as well.
            event.stopPropagation();
            if (sending.current) event.preventDefault();
          }}
        >
          <AlertDialog.Title className={styles.title}>
            {messages.cart.clearCartConfirmTitle}
          </AlertDialog.Title>
          <AlertDialog.Description className={styles.description}>
            {messages.cart.clearCartConfirmText}
          </AlertDialog.Description>
          {error ? (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          ) : null}
          {cart?.paymentPending ? (
            <p role="alert" className={styles.error}>
              {messages.cart.paymentPending}
            </p>
          ) : null}
          <div className={styles.actions}>
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" disabled={busy}>
                {messages.common.cancel}
              </Button>
            </AlertDialog.Cancel>
            <Button
              variant="accent"
              busy={busy}
              busyLabel={messages.cart.clearing}
              disabled={disabled || !cart || cart.paymentPending}
              onClick={() => void confirmClear()}
            >
              {messages.cart.clearCartConfirm}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
