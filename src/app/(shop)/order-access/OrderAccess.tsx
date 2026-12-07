"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { toCanonicalRwandaPhone } from "@/lib/phone-input";
import { runViewTransition } from "@/lib/view-transition";
import { messages } from "@/messages";
import styles from "./order-access.module.css";

type ViewState =
  | { kind: "opening" }
  | { kind: "expired" }
  | { kind: "invalid" }
  | { kind: "tokenError"; message: string }
  | { kind: "lookup" }
  | { kind: "linkSent"; reference: string };

const REFERENCE_FORMAT =
  /^BB-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/;

function normalizeReferenceInput(raw: string): string {
  const compact = raw.trim().toUpperCase().replace(/\s+/g, "");
  if (/^BB[A-Z0-9]{8}$/.test(compact)) {
    return `BB-${compact.slice(2, 6)}-${compact.slice(6)}`;
  }
  return compact;
}

/**
 * Handles both:
 * 1. One-time private link exchange from `#token=...` (DR-025), and
 * 2. Private-link-safe order lookup (`Order number` + `Phone`) from Tracking.dc.html (DR-090, CC-30).
 */
export function OrderAccess({ initialOrder = "" }: { initialOrder?: string }) {
  const router = useRouter();
  const [state, setState] = useState<ViewState>({ kind: "lookup" });
  const [reference, setReference] = useState(initialOrder);
  const [phone, setPhone] = useState("");
  const [refError, setRefError] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [lookupAlert, setLookupAlert] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [announcement, setAnnouncement] = useState("");

  const started = useRef(false);
  const token = useRef<string | null>(null);
  const submitLock = useRef(false);

  const exchange = useCallback(async () => {
    await Promise.resolve();
    const value = token.current;
    if (!value || value.length < 40 || value.length > 200) {
      setState({ kind: "invalid" });
      return;
    }
    setState({ kind: "opening" });
    try {
      const result = await api<{ orderId: string }>("/order-access/exchange", {
        method: "POST",
        body: { token: value },
      });
      token.current = null;
      runViewTransition(() => {
        router.replace(`/orders/${result.orderId}`);
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        token.current = null;
        setState({
          kind: /expired/i.test(error.message) ? "expired" : "invalid",
        });
      } else {
        setState({
          kind: "tokenError",
          message:
            error instanceof ApiError
              ? error.message
              : "Something went wrong. Please try again.",
        });
      }
    }
  }, [router]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const rawHash = window.location.hash.slice(1);
    const hasTokenParam =
      rawHash.includes("token=") || new URLSearchParams(rawHash).has("token");
    if (hasTokenParam) {
      token.current = new URLSearchParams(rawHash).get("token");
      window.history.replaceState(null, "", "/order-access");
      void Promise.resolve().then(() => exchange());
    }
  }, [exchange]);

  async function submitLookup(event: React.FormEvent) {
    event.preventDefault();
    if (submitting || submitLock.current) return;

    const normalizedRef = normalizeReferenceInput(reference);
    const canonicalPhone = toCanonicalRwandaPhone(phone);

    let nextRefErr: string | null = null;
    let nextPhoneErr: string | null = null;

    if (!normalizedRef) {
      nextRefErr = "Enter your order number (for example BB-P9J2-GX4B).";
    } else if (!REFERENCE_FORMAT.test(normalizedRef)) {
      nextRefErr =
        "Order not found — check the order number format (BB-XXXX-XXXX).";
    }

    if (!phone.trim()) {
      nextPhoneErr = "Enter the phone number used on the order.";
    } else if (!canonicalPhone) {
      nextPhoneErr = "Enter a valid Rwanda mobile number (07X XXX XXXX).";
    }

    setRefError(nextRefErr);
    setPhoneError(nextPhoneErr);
    setLookupAlert(null);

    if (nextRefErr || nextPhoneErr) {
      const msg = nextRefErr ?? nextPhoneErr ?? "";
      setAnnouncement(msg);
      window.requestAnimationFrame(() => {
        const targetId = nextRefErr ? "lookup-reference" : "lookup-phone";
        document.getElementById(targetId)?.focus();
      });
      return;
    }

    submitLock.current = true;
    setSubmitting(true);
    try {
      const result = await api<
        | { status: "READY"; orderId: string }
        | { status: "LINK_SENT_IF_MATCH" }
      >("/order-access/lookup", {
        method: "POST",
        body: { reference: normalizedRef, phone: canonicalPhone! },
      });

      if (result.status === "READY") {
        setAnnouncement(`Order ${normalizedRef} verified. Opening tracking.`);
        runViewTransition(() => {
          router.push(`/orders/${result.orderId}`);
        });
        return;
      }

      setAnnouncement(
        `If order ${normalizedRef} matches that phone number and an e-mail address is on file, a fresh private tracking link was sent to it.`,
      );
      runViewTransition(() => {
        setState({ kind: "linkSent", reference: normalizedRef });
      });
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? e.message
          : "We couldn't check that order right now. Please try again.";
      setLookupAlert(msg);
      setAnnouncement(msg);
    } finally {
      submitLock.current = false;
      setSubmitting(false);
    }
  }

  if (state.kind === "opening") {
    return (
      <div className="stack-3">
        <h1 className="page-title">Track your order</h1>
        <p role="status" aria-live="polite">
          {messages.order.accessOpening}
        </p>
      </div>
    );
  }

  if (
    state.kind === "expired" ||
    state.kind === "invalid" ||
    state.kind === "tokenError"
  ) {
    const title =
      state.kind === "expired"
        ? messages.order.accessExpiredTitle
        : state.kind === "invalid"
          ? messages.order.accessInvalidTitle
          : messages.order.accessUnavailableTitle;
    const body =
      state.kind === "expired"
        ? messages.order.accessExpiredBody
        : state.kind === "invalid"
          ? messages.order.accessInvalidBody
          : state.message;
    return (
      <div className={styles.card}>
        <h1 className={styles.title}>{title}</h1>
        <p role={state.kind === "tokenError" ? "alert" : undefined}>{body}</p>
        <p className="muted">{messages.order.orderUnchanged}</p>
        <div className="u-flex-wrap-3">
          {state.kind === "tokenError" ? (
            <Button onClick={() => void exchange()}>Try again</Button>
          ) : null}
          <Button
            variant="secondary"
            onClick={() =>
              runViewTransition(() => {
                setState({ kind: "lookup" });
              })
            }
          >
            Look up with order number
          </Button>
          <ButtonLink
            href="/help"
            variant={state.kind === "tokenError" ? "secondary" : "primary"}
          >
            {messages.checkout.contactSupport}
          </ButtonLink>
          <ButtonLink href="/shop" variant="secondary">
            {messages.order.continueShopping}
          </ButtonLink>
        </div>
      </div>
    );
  }

  if (state.kind === "linkSent") {
    return (
      <div className={styles.card}>
        <p className="visually-hidden" role="status" aria-live="polite">
          {announcement}
        </p>
        <span className={styles.badge}>Private link</span>
        <h1 className={styles.title}>Check your e-mail</h1>
        <p className={styles.desc}>
          If order <strong className="tabular">{state.reference}</strong>{" "}
          matches that phone number and an e-mail address is on file, we sent a
          fresh one-time tracking link to it.
        </p>
        <p className={styles.desc}>
          No e-mail address on the order? Open it in the browser you ordered
          from. On another device, contact us with the order number and the
          phone number you ordered with.
        </p>
        <p className="label-text muted">
          For your privacy, order details open only from your placing browser or
          your private order link.
        </p>
        <div className={styles.actions}>
          <Button
            variant="secondary"
            onClick={() =>
              runViewTransition(() => {
                setState({ kind: "lookup" });
                setAnnouncement("Back to order lookup.");
              })
            }
          >
            Different order
          </Button>
          <ButtonLink href="/help" variant="secondary">
            {messages.checkout.contactSupport}
          </ButtonLink>
          <ButtonLink href="/shop">{messages.order.continueShopping}</ButtonLink>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.card}>
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
      <h1 className={styles.title}>Where’s my order?</h1>
      <p className={styles.desc}>
        Enter your order number and the phone number on your order. On this
        browser your live timeline opens immediately; on a new device, if an
        e-mail address is on file, we send a fresh private tracking link. Without
        an address, contact us and our team will help.
      </p>

      <form className={styles.form} onSubmit={submitLookup} noValidate>
        <TextField
          id="lookup-reference"
          label="Order number"
          placeholder="BB-XXXX-XXXX"
          autoComplete="off"
          maxLength={24}
          value={reference}
          onChange={(event) => {
            setReference(event.target.value);
            if (refError) setRefError(null);
            if (lookupAlert) setLookupAlert(null);
          }}
          error={refError}
          help="Shown on your confirmation screen. If you gave an e-mail address, it is also in the confirmation e-mail."
        />

        <TextField
          id="lookup-phone"
          label="Phone you paid or ordered with"
          type="tel"
          inputMode="tel"
          autoComplete="tel"
          placeholder="078 XXX XXXX or 073 XXX XXXX"
          value={phone}
          onChange={(event) => {
            setPhone(event.target.value);
            if (phoneError) setPhoneError(null);
            if (lookupAlert) setLookupAlert(null);
          }}
          error={phoneError}
        />

        {lookupAlert ? (
          <p role="alert" className={styles.alertMsg}>
            {lookupAlert}
          </p>
        ) : null}

        <Button
          type="submit"
          full
          busy={submitting}
          busyLabel="Checking order…"
        >
          Track order
        </Button>
      </form>

      <div className={styles.helpFooter}>
        <span className="label-text muted">
          Already have a private link in an e-mail from us? Open it directly to
          view live tracking. Without an e-mail address, open the order in the
          browser you ordered from or contact us.
        </span>
        <ButtonLink href="/help" variant="quiet">
          {messages.checkout.contactSupport}
        </ButtonLink>
      </div>
    </div>
  );
}
