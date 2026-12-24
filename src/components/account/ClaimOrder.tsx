"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { toCanonicalRwandaPhone } from "@/lib/phone-input";
import { signInHref } from "@/lib/shopper-account";
import { useAccount } from "./AccountProvider";
import { AccountError, ContactShop } from "./AccountError";
import { CODE_REQUIRED, CodeField, focusSoon, ResendButton, useWait, type SentCode } from "./CodeField";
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
  onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await api(`/orders/${order.id}/claim`, { method: "POST" });
      onSaved();
    } catch (e) {
      setError(e);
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
  const [saved, setSaved] = useState(savedTo === "me");
  const page = `/orders/${order.id}`;
  if (saved)
    return (
      <span className={styles.saved} role="status">
        <CheckCircle2 size={20} aria-hidden="true" /> Saved to your account
      </span>
    );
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
        setSaved(true);
        router.refresh();
      }}
    />
  );
}

/** Adds an order placed on another device, with a code sent to the address on that order. */
export function ClaimByCode({ onSaved }: { onSaved: (orderId: string) => void }) {
  const [reference, setReference] = useState("");
  const [phone, setPhone] = useState("");
  const [errors, setErrors] = useState<{ reference?: string; phone?: string; code?: string }>({});
  const [codeId, setCodeId] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [wait, startWait] = useWait();
  const lock = useRef(false);
  const clear = (field: keyof typeof errors) => setErrors((before) => ({ ...before, [field]: undefined }));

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
    setBusy(true);
    setError(null);
    try {
      const sent = await api<SentCode>("/account/claim-codes", { method: "POST", body: { reference: reference.trim(), phone: canonical } });
      setCodeId(sent.codeId);
      setMessage(sent.message);
      setCode("");
      startWait(sent.resendAfterSeconds);
      focusSoon("claim-code");
    } catch (e) {
      const field = (name: string) => (e instanceof ApiError ? e.fieldErrors.find((f) => f.field === name)?.message : undefined);
      if (field("reference") || field("phone")) setErrors({ reference: field("reference"), phone: field("phone") });
      else setError(e);
      if (e instanceof ApiError && e.retryAfterSeconds) startWait(e.retryAfterSeconds);
    } finally {
      lock.current = false;
      setBusy(false);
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
    setBusy(true);
    setError(null);
    setErrors({});
    try {
      const { orderId } = await api<{ orderId: string }>(`/account/claim-codes/${codeId}/verify`, { method: "POST", body: { code } });
      setCodeId(null);
      setReference("");
      setPhone("");
      onSaved(orderId);
    } catch (e) {
      if (e instanceof ApiError && e.reason === "PROOF_REJECTED") {
        setErrors({ code: e.message });
        focusSoon("claim-code");
      } else setError(e);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  const failure = <ClaimError error={error} next="/orders" reference={reference} />;
  if (codeId)
    return (
      <form className={styles.form} onSubmit={verify} noValidate>
        <p role="status">{message}</p>
        <CodeField id="claim-code" value={code} onChange={(value) => {
            setCode(value);
            clear("code");
          }} error={errors.code} />
        {failure}
        <Button type="submit" full busy={busy} busyLabel="Checking the code">
          Add this order
        </Button>
        <ResendButton wait={wait} onClick={() => void send()} />
        <Button variant="quiet" full onClick={() => {
            setCodeId(null);
            focusSoon("claim-reference");
          }}>
          Change the order number or phone
        </Button>
      </form>
    );
  return (
    <form className={styles.form} onSubmit={send} noValidate>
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
        help="We send a code to the e-mail address on the order. An order without one cannot be added this way: contact us and we will help."
      />
      {failure}
      <Button type="submit" full busy={busy} busyLabel="Sending the code" disabled={wait > 0}>
        E-mail me a code
      </Button>
    </form>
  );
}
