"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import type { VendorCloseShop } from "@/modules/vendors/close-shop";
import { formatRwf } from "@/modules/shared/money";
import styles from "./Vendor.module.css";

// The owner closes the shop for good (DR-215). Two steps on one screen: type the word CLOSE and ask for a code, then
// enter the 6-digit code e-mailed for this shop. Nothing here decides anything: the server checks every rule again.

const WORD = "CLOSE";
const copy = {
  blockedTitle: "You cannot close your shop yet",
  blockedBody: "Closing is for a shop with nothing left to finish. Come back when these are done:",
  lead: "Closing your shop is permanent. Shoppers can no longer see it or order from it, and a closed shop cannot be opened again.",
  after: [
    "BeautyBOX pays the balance in your account on the next payout day, even if it is below the usual minimum.",
    "You can still sign in to read your balance, payouts and statements.",
    "Your identity documents are deleted 90 days after you close.",
  ],
  balance: (rwf: number) => `Your balance now is ${formatRwf(rwf)}.`,
  typeLabel: `Type ${WORD} to confirm`,
  typeHelp: "This makes sure you do not close your shop by accident.",
  send: "Send me a code",
  sending: "Sending the code",
  codeSent: (email: string | null) => `We sent a 6-digit code to ${email ?? "your e-mail address"}. It works for 10 minutes and only for closing this shop.`,
  code: "6-digit code",
  confirm: "Close my shop for good",
  confirming: "Closing your shop",
  resend: "Send a new code",
  back: "Go back",
  failed: "Something went wrong. Please try again.",
} as const;

export function CloseShopForm({ sellerId, email, state }: { sellerId: string; email: string | null; state: VendorCloseShop }) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [typedError, setTypedError] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<{ challengeId: string; expiresAt: number } | null>(null);
  const [otp, setOtp] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"code" | "close" | null>(null);
  // One key per intent, so a retry after a dropped connection cannot close the shop twice.
  const retry = useRef<{ intent: string; key: string } | null>(null);

  if (state.blockers.length > 0) {
    return (
      <Notice tone="warning" title={copy.blockedTitle} role="status">
        <p>{copy.blockedBody}</p>
        <ul>{state.blockers.map((blocker) => <li key={blocker.code}>{blocker.message}</li>)}</ul>
      </Notice>
    );
  }

  async function askForCode(event?: React.FormEvent) {
    event?.preventDefault();
    setError(null);
    setCodeError(null);
    if (typed.trim().toUpperCase() !== WORD) {
      setTypedError(`Type the word ${WORD} exactly as shown.`);
      document.getElementById("close-word")?.focus();
      return;
    }
    setTypedError(null);
    setBusy("code");
    try {
      const sent = await api<{ challengeId: string; expiresAt: string }>("/vendor/step-up", {
        method: "POST", body: { action: "VENDOR_CLOSE_SHOP", expectedSellerId: sellerId, expectedVersion: state.version },
      });
      setChallenge({ challengeId: sent.challengeId, expiresAt: Date.parse(sent.expiresAt) });
      setOtp("");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setBusy(null);
    }
  }

  async function close(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge) return;
    if (Date.now() >= challenge.expiresAt) {
      setChallenge(null);
      setError("Your code has expired. Send a new one.");
      return;
    }
    if (!/^\d{6}$/.test(otp)) {
      setCodeError("Enter the 6 digits from the e-mail.");
      return;
    }
    setBusy("close");
    setError(null);
    setCodeError(null);
    const body = { expectedSellerId: sellerId, expectedVersion: state.version, confirm: WORD, stepUp: { challengeId: challenge.challengeId, code: otp } };
    const intent = JSON.stringify(body);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      await api("/vendor/close-shop", { method: "POST", idempotencyKey: retry.current.key, body });
      retry.current = null;
      // The shop is closed: this account now sees only its money and statements.
      router.replace("/vendor/closed");
      router.refresh();
    } catch (cause) {
      // A wrong or used-up code is fixed next to the field; anything else is shown above it.
      if (cause instanceof ApiError && cause.status === 401) setCodeError(cause.message);
      else setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setOtp("");
      setBusy(null);
    }
  }

  return (
    <div className={styles.stack}>
      <p className={styles.lead}>{copy.lead}</p>
      <ul>
        <li>{copy.balance(state.balanceRwf)}</li>
        {copy.after.map((line) => <li key={line}>{line}</li>)}
      </ul>

      {error ? <Notice tone="danger" title={error} role="alert" /> : null}

      {!challenge ? (
        <form className={styles.stack} onSubmit={askForCode} noValidate aria-label="Close my shop">
          <TextField
            id="close-word" label={copy.typeLabel} help={copy.typeHelp} autoComplete="off" autoCapitalize="characters"
            value={typed} error={typedError ?? undefined} onChange={(event) => setTyped(event.target.value)}
          />
          <div className={styles.actions}>
            <Button type="submit" busy={busy === "code"} busyLabel={copy.sending}>{copy.send}</Button>
            <ButtonLink variant="quiet" href="/vendor/settings">{copy.back}</ButtonLink>
          </div>
        </form>
      ) : (
        <form className={styles.stack} onSubmit={close} noValidate aria-label="Confirm with your code">
          <p>{copy.codeSent(email)}</p>
          <TextField
            id="close-code" label={copy.code} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={otp} disabled={busy !== null} error={codeError ?? undefined}
            onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
          />
          <div className={styles.actions}>
            <Button type="submit" busy={busy === "close"} busyLabel={copy.confirming}>{copy.confirm}</Button>
            <Button variant="secondary" onClick={() => void askForCode()} busy={busy === "code"} busyLabel={copy.sending} disabled={busy === "close"}>
              {copy.resend}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
