"use client";

import { useEffect, useState } from "react";
import { MapPin } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { maskEmail, signInHref } from "@/lib/shopper-account";
import type { Point } from "@/lib/types";
import { messages } from "@/messages";
import type { SavedAddress } from "@/modules/customers/addresses";
import type { OrderSummary } from "@/modules/customers/orders";
import { useAccount } from "./AccountProvider";
import { errorText, focusSoon } from "./CodeField";
import styles from "./Account.module.css";

// What an account adds to checkout (Phase 2 M4a, DR-200 and DR-201). A guest sees the checkout as it is,
// with one line that offers to sign in. Everything here is absent while shopper accounts are off.

/** Where the order will be saved, named so that nobody pays into the account left open by somebody else. */
export function CheckoutAccountNote() {
  const { status, customer, signOut } = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (status !== "signed-in" || !customer) return null;
  return (
    <div className={styles.panel}>
      <p>This order will be saved to {maskEmail(customer.email)}.</p>
      <div className={styles.addressChoices}>
        <span className={styles.inlineLink}>Not you?</span>
        <button
          type="button"
          className={styles.textButton}
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(null);
            signOut().catch((e: unknown) => {
              setError(errorText(e));
              setBusy(false);
            });
          }}
        >
          {busy ? "Signing out" : "Sign out"}
        </button>
      </div>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
    </div>
  );
}

/** Under "No account needed": one quiet way in for a guest who has an account. */
export function CheckoutSignIn() {
  const { status } = useAccount();
  if (status !== "guest") return null;
  return (
    <p className="label-text">
      <a className={styles.inlineLink} href={signInHref("/checkout")}>
        Have an account? Sign in
      </a>
    </p>
  );
}

export function useSavedAddresses() {
  const { status } = useAccount();
  const [addresses, setAddresses] = useState<SavedAddress[] | null>(null);
  useEffect(() => {
    if (status !== "signed-in") return;
    let active = true;
    api<{ items: SavedAddress[] }>("/account/addresses")
      .then(({ items }) => {
        if (active) setAddresses(items);
      })
      .catch(() => {
        // Checkout works without them.
      });
    return () => {
      active = false;
    };
  }, [status]);
  return { addresses, add: (address: SavedAddress) => setAddresses((now) => [...(now ?? []), address]) };
}

export function SavedAddressChoices({ addresses, onPick }: { addresses: SavedAddress[] | null; onPick: (address: SavedAddress) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!addresses || addresses.length === 0) return null;
  return (
    <div className={styles.panel} role="group" aria-label="Your saved addresses">
      <p>
        <strong>Use a saved address</strong>
      </p>
      <div className={styles.addressChoices}>
        {addresses.map((address) => (
          <Button
            key={address.id}
            variant="secondary"
            onClick={() => {
              onPick(address);
              setPicked(address.label);
            }}
          >
            <MapPin size={18} aria-hidden="true" /> {address.label}
          </Button>
        ))}
      </div>
      <p role="status" className="label-text">
        {picked ? `${picked} is filled in. Check the details, then continue.` : ""}
      </p>
    </div>
  );
}

type AddressDraft = { name: string; phone: string | null; landmark: string; instructions: string; destination: Point };

export function SaveThisAddress({ draft, addresses, onSaved }: { draft: AddressDraft; addresses: SavedAddress[] | null; onSaved: (address: SavedAddress) => void }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);
  if (!addresses || !draft.phone || !draft.name.trim()) return null;
  const known = addresses.some(
    ({ destination, recipient }) =>
      Math.abs(destination.lat - draft.destination.lat) < 1e-6 && Math.abs(destination.lng - draft.destination.lng) < 1e-6 &&
      recipient.phone === draft.phone && recipient.name === draft.name.trim() && (recipient.landmark ?? "") === draft.landmark.trim(),
  );
  if (saved)
    return (
      <p role="status" className="label-text">
        {saved} is saved to your account.
      </p>
    );
  if (known) return null;

  async function save() {
    if (!label.trim()) {
      setLabelError("Name this address, for example Home or Work.");
      document.getElementById("save-address-label")?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    setLabelError(null);
    try {
      const address = await api<SavedAddress>("/account/addresses", {
        method: "POST",
        body: {
          label: label.trim(),
          recipient: {
            name: draft.name.trim(),
            phone: draft.phone,
            ...(draft.landmark.trim() ? { landmark: draft.landmark.trim() } : {}),
            ...(draft.instructions.trim() ? { instructions: draft.instructions.trim() } : {}),
          },
          destination: draft.destination,
        },
      });
      setSaved(address.label);
      onSaved(address);
    } catch (e) {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.field === "label") : undefined;
      if (field) setLabelError(field.message);
      else setError(e instanceof ApiError ? (e.fieldErrors[0]?.message ?? e.message) : messages.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  if (!open)
    return (
      <Button variant="secondary" full onClick={() => {
        setOpen(true);
        focusSoon("save-address-label");
      }}>
        Save this address
      </Button>
    );
  return (
    <div className={styles.panel} role="group" aria-label="Save this address">
      <TextField
        id="save-address-label"
        label="Name of this address"
        placeholder="Home, Work, Mum"
        autoComplete="off"
        maxLength={40}
        value={label}
        onChange={(event) => {
          setLabel(event.target.value);
          setLabelError(null);
        }}
        onKeyDown={(event) => {
          // This field sits inside the checkout form: Enter saves the address, it does not continue.
          if (event.key !== "Enter") return;
          event.preventDefault();
          void save();
        }}
        error={labelError}
      />
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      <Button variant="secondary" full busy={busy} busyLabel="Saving" onClick={() => void save()}>
        Save address
      </Button>
    </div>
  );
}

/**
 * The checkout of an unfinished payment is no longer open in this browser, because the account was signed
 * out here. Its owner gets the same answer after signing in again, although the order itself opens.
 */
export function ClosedAtSignOut() {
  const { status } = useAccount();
  const [order, setOrder] = useState<OrderSummary | null>(null);
  const signedIn = status === "signed-in";
  useEffect(() => {
    if (!signedIn) return;
    let active = true;
    api<{ items: OrderSummary[] }>("/account/orders")
      .then(({ items }) => {
        if (active) setOrder(items.find((item) => item.state === "AWAITING_PAYMENT") ?? null);
      })
      .catch(() => {
        // The orders page is offered either way.
      });
    return () => {
      active = false;
    };
  }, [signedIn]);
  return (
    <Notice
      tone="warning"
      role="alert"
      title="This order was closed on this device when its account was signed out."
      actions={
        signedIn ? (
          <ButtonLink href={order ? `/orders/${order.id}` : "/orders"} variant="secondary">
            {order ? `Open order ${order.reference}` : "See your orders"}
          </ButtonLink>
        ) : (
          <ButtonLink href={signInHref("/orders")} reload variant="secondary">
            Sign in to see the order
          </ButtonLink>
        )
      }
    >
      <p>
        If you approved the payment on your phone, it still counts: do not pay again.{" "}
        {signedIn ? "Your order and its payment are on the order's page." : "Sign in with the account that placed it to follow the order."}
      </p>
    </Notice>
  );
}
