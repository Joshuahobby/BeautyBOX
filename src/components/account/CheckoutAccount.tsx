"use client";

import { useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { createIntentKey } from "@/lib/intent-key";
import { KIGALI_ZONES } from "@/lib/kigali-zones";
import { MAX_ADDRESSES, maskEmail, signInHref } from "@/lib/shopper-account";
import type { Checkout, Point } from "@/lib/types";
import { messages } from "@/messages";
import type { SavedAddress } from "@/modules/customers/addresses";
import { useAccount } from "./AccountProvider";
import { focusSoon } from "./CodeField";
import { Outcome } from "./Outcome";
import { SignOutError } from "./SignOutError";
import styles from "./Account.module.css";

// What an account adds to checkout (Phase 2 M4a, DR-200 and DR-201). A guest sees the checkout as it is,
// with one line that offers to sign in. Everything here is absent while shopper accounts are off.

/**
 * Where the order will be saved, named so that nobody pays into the account left open by somebody else.
 * When the page could not check who is signed in, it says so. Nothing here stops anybody from paying.
 */
export function CheckoutAccountNote() {
  const { status, customer, askAgain, signOut } = useAccount();
  const [busy, setBusy] = useState<"ask" | "leave" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [asked, setAsked] = useState(false);
  const panel = useRef<HTMLDivElement>(null);
  const known = status === "signed-in" && customer ? customer : null;
  if (!known && status !== "unknown" && !(asked && status === "guest")) return null;

  async function run(what: "ask" | "leave") {
    setBusy(what);
    setError(null);
    try {
      await (what === "ask" ? askAgain() : signOut());
      // A sign-out loads the page again: stay busy until then.
      if (what === "leave") return;
      setAsked(true);
      panel.current?.focus();
    } catch (e) {
      setError(e);
    }
    setBusy(null);
  }

  const leave = (
    <button type="button" className={styles.textButton} disabled={busy !== null} onClick={() => void run("leave")}>
      {busy === "leave" ? "Signing out" : "Sign out"}
    </button>
  );
  return (
    <div ref={panel} tabIndex={-1} className={`${styles.panel} ${styles.outcome}`}>
      {known ? (
        <>
          <p>This order will be saved to {maskEmail(known.email)}.</p>
          <div className={styles.addressChoices}>
            <span className={styles.inlineLink}>Not you?</span>
            {leave}
          </div>
        </>
      ) : status === "guest" ? (
        <p role="status">You are not signed in on this device.</p>
      ) : (
        <>
          <p role="status">
            We could not check whether you are signed in. This order may be saved to the account open on this device.
          </p>
          <p role="status" className={asked ? undefined : "visually-hidden"}>
            {asked ? "We still could not check. You can continue and pay." : ""}
          </p>
          <div className={`${styles.addressChoices} ${styles.apart}`}>
            <button type="button" className={styles.textButton} disabled={busy !== null} onClick={() => void run("ask")}>
              {busy === "ask" ? "Checking" : "Try again"}
            </button>
            {leave}
          </div>
        </>
      )}
      <SignOutError error={error} />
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

/** `loading` until the page knows whether there are any; a guest, and a shop without accounts, never wait. */
export function useSavedAddresses() {
  const { status } = useAccount();
  const [addresses, setAddresses] = useState<SavedAddress[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (status !== "signed-in") return;
    let active = true;
    api<{ items: SavedAddress[] }>("/account/addresses")
      .then(({ items }) => {
        if (active) setAddresses(items);
      })
      .catch(() => {
        // Checkout works without them.
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [status]);
  return {
    addresses,
    failed,
    loading: status === "checking" || (status === "signed-in" && addresses === null && !failed),
    add: (address: SavedAddress) => setAddresses((now) => [...(now ?? []), address]),
  };
}

/**
 * The saved addresses, at the top of the first step. When they are still on their way as the form appears,
 * their place is kept, so that nothing under it moves while the shopper is typing. When the page learns
 * only later that somebody is signed in, there is no such place: they then appear below the fields and the
 * note that names the account, and a screen reader is told. The form holds one of each, and the moment it
 * opens decides which one speaks.
 */
export function SavedAddressChoices({
  place,
  addresses,
  loading,
  failed,
  onPick,
}: {
  place: "top" | "below";
  addresses: SavedAddress[] | null;
  loading: boolean;
  failed: boolean;
  onPick: (address: SavedAddress) => void;
}) {
  const [picked, setPicked] = useState<string | null>(null);
  const [late] = useState(place === "top" && loading);
  const none = !addresses || addresses.length === 0;
  const [mine] = useState((place === "top") === (loading || failed || !none));
  const { status } = useAccount();
  if (!mine) return null;
  const below = place === "below";
  const panel = none && (below || (!late && !failed)) ? null : (
    <div className={`${styles.panel} ${late ? styles.addressPanel : ""}`} role="group" aria-label="Your saved addresses">
      {none ? (
        <p role="status">{loading
            ? "Loading your saved addresses"
            : failed
              ? "We could not load your saved addresses. Fill in the details below."
              : "Fill in the details below."}</p>
      ) : (
        <>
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
            {picked ? `${picked} is filled in. Check the details${below ? " above" : ""}, then continue.` : ""}
          </p>
        </>
      )}
    </div>
  );
  if (!below) return panel;
  if (status === "guest" || status === "off") return null;
  return (
    <>
      {/* There before the addresses are, so that a screen reader hears of them. */}
      <p role="status" className="visually-hidden">
        {none ? "" : "You can now use a saved address."}
      </p>
      {panel}
    </>
  );
}

const near = (a: Point, b: Point, by = 1e-6) => Math.abs(a.lat - b.lat) < by && Math.abs(a.lng - b.lng) < by;

type AddressDraft = { name: string; phone: string | null; landmark: string; instructions: string; destination: Point };

export function SaveThisAddress({ draft, addresses, onSaved }: { draft: AddressDraft; addresses: SavedAddress[] | null; onSaved: (address: SavedAddress) => void }) {
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [labelError, setLabelError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState<{ label: string; details: string } | null>(null);
  const [intentKey] = useState(createIntentKey);
  if (!addresses || !draft.phone || !draft.name.trim()) return null;
  const details = JSON.stringify(draft);
  const known = addresses.some(
    ({ destination, recipient }) =>
      near(destination, draft.destination) &&
      recipient.phone === draft.phone && recipient.name === draft.name.trim() && (recipient.landmark ?? "") === draft.landmark.trim(),
  );
  if (saved?.details === details)
    return (
      <Outcome>
        <p role="status" className="label-text">
          {saved.label} is saved to your account.
        </p>
      </Outcome>
    );
  if (known || addresses.length >= MAX_ADDRESSES) return null;

  async function save() {
    if (!label.trim()) {
      setLabelError("Name this address, for example Home or Work.");
      document.getElementById("save-address-label")?.focus();
      return;
    }
    setBusy(true);
    setError(null);
    setLabelError(null);
    const body = {
      label: label.trim(),
      recipient: {
        name: draft.name.trim(),
        phone: draft.phone,
        ...(draft.landmark.trim() ? { landmark: draft.landmark.trim() } : {}),
        ...(draft.instructions.trim() ? { instructions: draft.instructions.trim() } : {}),
      },
      destination: draft.destination,
    };
    try {
      // Pressed again after a lost answer, it is the same request: never a second address.
      const address = await api<SavedAddress>("/account/addresses", { method: "POST", idempotencyKey: intentKey.keyFor(body), body });
      intentKey.answered();
      setSaved({ label: address.label, details });
      setOpen(false);
      setLabel("");
      onSaved(address);
    } catch (e) {
      intentKey.answered(e);
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.field === "label") : undefined;
      if (field) setLabelError(field.message);
      else setError(e instanceof ApiError ? (e.fieldErrors[0]?.message ?? e.message) : messages.errors.generic);
    } finally {
      setBusy(false);
    }
  }

  if (!open)
    return (
      <Button id="save-this-address" variant="secondary" full onClick={() => {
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
      <Button
        variant="quiet"
        full
        disabled={busy}
        onClick={() => {
          setOpen(false);
          setLabelError(null);
          setError(null);
          focusSoon("save-this-address");
        }}
      >
        Cancel
      </Button>
    </div>
  );
}

/** A closed checkout whose bag is still waiting for a payment. */
export const BAG_PAYING = "A payment for this bag is still being checked. Please try again in a few minutes.";
/** After "Try again", when nothing has changed. */
export const STILL_PAYING = "Still being checked.";
/** The id of the button "Try again", which gets the focus back. */
export const TRY_AGAIN = "checkout-try-again";

/**
 * The order of an unfinished payment no longer opens in this browser: its account was signed out here,
 * support sent its owner a new link, or the guest session is gone. The page cannot know which, so it names
 * no reason and guesses no order. `paying`: the bag itself still waits for a payment, whoever made it.
 */
export function ClosedOrder({
  paying = false,
  onRetry,
  trying = null,
}: {
  paying?: boolean;
  onRetry?: () => void;
  /** The last "Try again" is under way, or it changed nothing. */
  trying?: "busy" | "same" | null;
}) {
  const { status } = useAccount();
  if (status === "checking")
    return (
      <p role="status" className="muted">
        {messages.a11y.loading}
      </p>
    );
  const signedIn = status === "signed-in";
  return (
    <Notice
      tone="warning"
      role="alert"
      title="This order no longer opens on this device."
      actions={
        <>
          {paying && onRetry ? (
            <Button id={TRY_AGAIN} variant="secondary" busy={trying === "busy"} busyLabel="Checking" onClick={onRetry}>
              {messages.catalog.retry}
            </Button>
          ) : null}
          {signedIn ? (
            <ButtonLink href="/orders" variant="secondary">
              See your orders
            </ButtonLink>
          ) : (
            <>
              <ButtonLink href="/order-access" variant="secondary">
                Find an order
              </ButtonLink>
              <ButtonLink href={signInHref("/orders")} reload variant="secondary">
                Sign in
              </ButtonLink>
            </>
          )}
        </>
      }
    >
      {paying ? <p>{BAG_PAYING}</p> : null}
      {paying && trying === "same" ? <p role="status">{STILL_PAYING}</p> : null}
      <p>
        If you approved the payment on your phone, it still counts: do not pay again.{" "}
        {signedIn
          ? "If the order is saved to your account, you will find it in your orders. If it is saved to another account, sign out, then sign in to that account."
          : "If you saved the order to an account, sign in to see it. If not, find it with your order number and phone."}
      </p>
    </Notice>
  );
}

/** "Mum (Remera)": the saved address the checkout is going to, with its area when it is one. */
export function savedPlaceLabel(address: Pick<SavedAddress, "label" | "destination">): string {
  const area = KIGALI_ZONES.find(({ point }) => near(point, address.destination, 1e-5));
  return area ? `${address.label} (${area.name})` : address.label;
}

/** The saved address with these very details, for a checkout that was filled in before a reload. */
export function savedAddressOf(addresses: SavedAddress[] | null, { recipient, destination }: Pick<Checkout, "recipient" | "destination">): SavedAddress | null {
  if (!recipient || !destination) return null;
  return addresses?.find((address) => near(address.destination, destination) && address.recipient.phone === recipient.phone && address.recipient.name === recipient.name) ?? null;
}
