"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import styles from "./Vendor.module.css";

type Challenge = { challengeId: string; expiresAt: string };

/**
 * Last check before the application is sent: an e-mailed 6-digit code, tied to this shop and the
 * version being sent. The code is never shown by the server; the person types it here and the
 * parent sends it with the application. A new code replaces the old one.
 */
export function StepUpDialog({
  open,
  onOpenChange,
  email,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the code was sent, shown so the person knows which inbox to open. */
  email: string | null;
  /** Sends the application with the code. Throw (an ApiError) to show why it did not work. */
  onConfirm: (proof: { challengeId: string; otp: string }) => Promise<void>;
}) {
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const requested = useRef(false);

  const issue = useCallback(async () => {
    setIssuing(true);
    setError(null);
    setCodeError(null);
    setOtp("");
    try {
      setChallenge(await api<Challenge>("/vendor/step-up", { method: "POST", body: { action: "VENDOR_ONBOARDING_SUBMIT" } }));
    } catch (cause) {
      setChallenge(null);
      setError(cause instanceof ApiError ? cause.message : "We could not send the code. Try again.");
    } finally {
      setIssuing(false);
    }
  }, []);

  // One code per opening; closing forgets it.
  useEffect(() => {
    if (open && !requested.current) {
      requested.current = true;
      void Promise.resolve().then(issue);
    }
    if (!open) {
      requested.current = false;
      void Promise.resolve().then(() => {
        setChallenge(null);
        setOtp("");
        setError(null);
        setCodeError(null);
      });
    }
  }, [open, issue]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge) return;
    if (!/^\d{6}$/.test(otp.trim())) {
      setCodeError("Enter the 6-digit code from your email.");
      return;
    }
    setBusy(true);
    setError(null);
    setCodeError(null);
    try {
      await onConfirm({ challengeId: challenge.challengeId, otp: otp.trim() });
    } catch (cause) {
      const message = cause instanceof ApiError ? cause.message : "Something went wrong. Please try again.";
      // A wrong or used-up code is fixed next to the field; anything else is shown above it.
      if (cause instanceof ApiError && (cause.code === "VALIDATION_ERROR" || cause.status === 403)) setCodeError(message);
      else setError(message);
      setOtp("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={(next) => (busy ? undefined : onOpenChange(next))}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content className={styles.dialog} aria-describedby="step-up-description">
          <Dialog.Title className="section-title">Confirm it is you</Dialog.Title>
          <p id="step-up-description">
            {challenge
              ? `We emailed a 6-digit code${email ? ` to ${email}` : ""}. Enter it to send your application. The code only works for the application as it is now.`
              : "We are sending you a 6-digit code by email."}
          </p>
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          <form className={styles.stack} onSubmit={submit} noValidate>
            <TextField
              id="step-up-code"
              label="6-digit code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={otp}
              disabled={!challenge || busy}
              onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
              error={codeError}
            />
            <div className={styles.actions}>
              <Button type="submit" busy={busy} busyLabel="Sending your application" disabled={!challenge || issuing}>
                Send application
              </Button>
              <Button variant="secondary" onClick={() => void issue()} busy={issuing} busyLabel="Sending a code" disabled={busy}>
                Send a new code
              </Button>
            </div>
          </form>
          <div>
            <Dialog.Close asChild>
              <Button variant="quiet" disabled={busy}>
                Cancel
              </Button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
