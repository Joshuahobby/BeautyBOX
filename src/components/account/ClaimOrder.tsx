"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection } from "@/lib/api-client";
import { toCanonicalRwandaPhone } from "@/lib/phone-input";
import { orderNumber, signInHref } from "@/lib/shopper-account";
import { CODE_EXPIRED, codeProblem, forgetCode, keepCode, markTried, savedCode } from "@/lib/shopper-codes";
import type { OrderSummary } from "@/modules/customers/orders";
import { useAccount } from "./AccountProvider";
import { AccountError, ContactShop } from "./AccountError";
import { CODE_REQUIRED, CodeField, focusSoon, ResendButton, useWait, waitOr, type SentCode } from "./CodeField";
import { Outcome } from "./Outcome";
import styles from "./Account.module.css";

// Saving an order to the account (Phase 2 M4a, DR-200): one tap for an order this browser can open, and
// for any other order a code sent to the e-mail address on that order.

function ClaimError({ error, next, reference }: { error: unknown; next: string; reference: string }) {
  const taken = error instanceof ApiError && error.code === "CONFLICT";
  return (
    <AccountError error={error} next={next}>
      {taken ? <ContactShop about={`Hello BeautyBOX, order ${reference} is saved to another account. Can you help?`} /> : null}
    </AccountError>
  );
}

export function SaveOrderButton({
  order,
  next,
  onSaved,
}: {
  order: { id: string; reference: string };
  next: string;
  /** The button stays busy until this has finished. */
  onSaved: () => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/orders/${order.id}/claim`, { method: "POST" });
      await onSaved();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant="secondary" busy={busy} busyLabel="Saving" onClick={() => void save()}>
        Save to my account<span className="visually-hidden"> (order {order.reference})</span>
      </Button>
      <ClaimError error={error} next={next} reference={order.reference} />
    </>
  );
}

/** On an order's own page. `savedTo` comes from the server: this account, some account, or none. */
export function OrderPageClaim({ order, savedTo }: { order: { id: string; reference: string }; savedTo: "me" | "another" | "none" }) {
  const { status } = useAccount();
  const router = useRouter();
  const [justSaved, setJustSaved] = useState(false);
  const page = `/orders/${order.id}`;
  const saved = (
    <span className={styles.saved} role="status">
      <CheckCircle2 size={20} aria-hidden="true" /> Saved to your account
    </span>
  );
  if (justSaved) return <Outcome>{saved}</Outcome>;
  if (savedTo === "me") return saved;
  if (savedTo === "another" || status === "off" || status === "checking") return null;
  if (status === "guest")
    return (
      <ButtonLink href={signInHref(page)} reload variant="secondary">
        Sign in to save this order
      </ButtonLink>
    );
  return (
    <SaveOrderButton
      order={order}
      next={page}
      onSaved={() => {
        setJustSaved(true);
        router.refresh();
      }}
    />
  );
}

const AFTER_RELOAD =
  "If your details matched an order with an e-mail address, we sent a 6-digit code to that address. It works for 10 minutes.";
const SENT_AGAIN = "If these details match an order with an e-mail address, we sent a new 6-digit code to that address.";
const MAY_BE_SAVED = "This order may already be saved. Check your orders before you ask for another code.";

/**
 * Adds an order placed on another device, with a code sent to the address on that order. `known` are the
 * orders the page already lists as saved.
 */
export function ClaimByCode({ known, onSaved }: { known: string[]; onSaved: () => void }) {
  const [reference, setReference] = useState("");
  const [phone, setPhone] = useState("");
  const [errors, setErrors] = useState<{ reference?: string; phone?: string; code?: string }>({});
  const [codeId, setCodeId] = useState<string | null>(null);
  // After a reload the page no longer knows the order: a new code needs it again, and the old one still works.
  const [askingAgain, setAskingAgain] = useState(false);
  const [message, setMessage] = useState(AFTER_RELOAD);
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState<"send" | "verify" | null>(null);
  const [wait, startWait] = useWait("claim");
  const lock = useRef(false);
  // An earlier try with this code got no answer, also before a reload: it may have worked.
  const unsure = useRef(false);
  const clear = (field: keyof typeof errors) => setErrors((before) => ({ ...before, [field]: undefined }));

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      const saved = active ? savedCode("claim") : null;
      if (!saved) return;
      if (saved.expired) {
        forgetCode("claim");
        setExpired(true);
        return;
      }
      unsure.current = saved.tried;
      setReference("");
      setPhone("");
      setCodeId(saved.codeId);
    });
    return () => {
      active = false;
    };
  }, []);

  async function send(event?: React.FormEvent) {
    event?.preventDefault();
    if (lock.current) return;
    const canonical = toCanonicalRwandaPhone(phone);
    const next = {
      reference: reference.trim() ? undefined : "Enter your order number (for example BB-P9J2-GX4B).",
      phone: canonical ? undefined : "Enter a valid Rwanda mobile number (07X XXX XXXX).",
    };
    setErrors(next);
    if (next.reference || next.phone) return focusSoon(next.reference ? "claim-reference" : "claim-phone");
    lock.current = true;
    setBusy("send");
    setError(null);
    setExpired(false);
    try {
      const sent = await api<SentCode>("/account/claim-codes", { method: "POST", body: { reference: reference.trim(), phone: canonical } });
      keepCode("claim", sent.codeId);
      unsure.current = false;
      setCodeId(sent.codeId);
      setAskingAgain(false);
      setMessage(codeId ? SENT_AGAIN : sent.message);
      setCode("");
      startWait(sent.resendAfterSeconds);
      focusSoon("claim-code");
    } catch (e) {
      const field = (name: string) => (e instanceof ApiError ? e.fieldErrors.find((f) => f.field === name)?.message : undefined);
      if (field("reference") || field("phone")) {
        setErrors({ reference: field("reference"), phone: field("phone") });
        focusSoon(field("reference") ? "claim-reference" : "claim-phone");
      } else setError(e);
      if (e instanceof ApiError && e.retryAfterSeconds) startWait(e.retryAfterSeconds);
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  function saved() {
    forgetCode("claim");
    setCodeId(null);
    setCode("");
    setReference("");
    setPhone("");
    onSaved();
  }

  /**
   * Did the lost try work? Yes when the account shows this order now, or a saved order this page did not
   * know. "maybe" when the page cannot tell: after a reload it knows no number, and lists the order already.
   */
  async function savedAfterAll(): Promise<"yes" | "no" | "maybe"> {
    const typed = orderNumber(reference);
    try {
      const { items } = await api<{ items: OrderSummary[] }>("/account/orders");
      if (typed) return items.some((order) => order.reference === typed) ? "yes" : "no";
      return items.some((order) => !known.includes(order.id)) ? "yes" : "maybe";
    } catch {
      return "maybe";
    }
  }

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (lock.current) return;
    if (code.length !== 6) {
      setErrors({ code: CODE_REQUIRED });
      return focusSoon("claim-code");
    }
    lock.current = true;
    setBusy("verify");
    setError(null);
    setErrors({});
    markTried("claim", true);
    try {
      await api<{ orderId: string }>(`/account/claim-codes/${codeId}/verify`, { method: "POST", body: { code } });
      saved();
    } catch (e) {
      if (!isDefiniteRejection(e)) unsure.current = true;
      markTried("claim", unsure.current);
      const wrong = codeProblem("claim", e);
      const lost = wrong && unsure.current ? await savedAfterAll() : "no";
      if (lost === "yes") return saved();
      if (wrong) {
        setErrors({ code: lost === "maybe" ? MAY_BE_SAVED : wrong });
        focusSoon("claim-code");
      } else setError(e);
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  const failure = <ClaimError error={error} next="/orders" reference={reference} />;
  if (codeId && !askingAgain)
    return (
      <form className={styles.form} onSubmit={verify} noValidate>
        <p id="claim-code-sent" role="status">
          {message}
        </p>
        <CodeField id="claim-code" value={code} onChange={(value) => {
            setCode(value);
            clear("code");
          }} error={errors.code} />
        {failure}
        <Button type="submit" full busy={busy === "verify"} disabled={busy !== null} busyLabel="Checking the code">
          Add this order
        </Button>
        <ResendButton
          wait={wait}
          busy={busy === "send"}
          onClick={() => {
            if (reference) return void send();
            setAskingAgain(true);
            focusSoon("claim-reference");
          }}
        />
        <Button variant="quiet" full disabled={busy !== null} onClick={() => {
            forgetCode("claim");
            setCodeId(null);
            setError(null);
            setErrors({});
            focusSoon("claim-reference");
          }}>
          Change the order number or phone
        </Button>
      </form>
    );
  return (
    <form className={styles.form} onSubmit={send} noValidate>
      {askingAgain ? <p>Enter the order number and phone again to get a new code.</p> : null}
      {expired ? <Notice tone="warning" title={CODE_EXPIRED} role="status" /> : null}
      <TextField
        id="claim-reference"
        label="Order number"
        placeholder="BB-XXXX-XXXX"
        autoComplete="off"
        maxLength={24}
        value={reference}
        onChange={(event) => {
          setReference(event.target.value);
          clear("reference");
        }}
        error={errors.reference}
      />
      <TextField
        id="claim-phone"
        label="Phone you paid or ordered with"
        type="tel"
        inputMode="tel"
        autoComplete="tel"
        value={phone}
        onChange={(event) => {
          setPhone(event.target.value);
          clear("phone");
        }}
        error={errors.phone}
        help="We send a code to the e-mail address on the order."
      />
      {failure}
      <Button type="submit" full busy={busy === "send"} busyLabel="Sending the code" disabled={wait > 0}>
        {waitOr(wait, "E-mail me a code")}
      </Button>
      {askingAgain ? (
        <Button variant="secondary" full disabled={busy !== null} onClick={() => {
            setAskingAgain(false);
            setErrors({});
            focusSoon("claim-code");
          }}>
          Enter the code you have
        </Button>
      ) : null}
      <div>
        <p className={styles.lead}>An order without an e-mail address cannot be added this way: contact us and we will help.</p>
        <ContactShop about="Hello BeautyBOX, I want to add an order to my account. The order has no e-mail address. Can you help?" />
      </div>
    </form>
  );
}
