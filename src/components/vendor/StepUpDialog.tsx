"use client";

import { useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import { reusableChallenge, type StepUpChallenge } from "@/lib/vendor-onboarding-form";
import styles from "./Vendor.module.css";

/**
 * Last check before the application is sent: an e-mailed 6-digit code, tied to this shop and the
 * version being sent. The code is never shown by the server; the person types it here and the
 * parent sends it with the application.
 *
 * The code that was sent is kept while the application stays the same and the code has not
 * expired, even when the window is closed and opened again. The server waits a minute between
 * codes but allows five tries on one code, so a mistyped digit must not cost a new code.
 */
export function StepUpDialog({
  open,
  onOpenChange,
  email,
  version,
  checkReady,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the code was sent, shown so the person knows which inbox to open. */
  email: string | null;
  /** The version of the application the code is tied to. A different version needs a new code. */
  version: number;
  /** False once the one-use security check has been spent and must be completed again. */
  checkReady: boolean;
  /**
   * Sends the application with the code. Resolve when the dialog has nothing more to say (the page
   * shows the outcome itself); throw an ApiError to show a wrong or used-up code next to the field.
   */
  onConfirm: (proof: { challengeId: string; otp: string }) => Promise<void>;
}) {
  const [challenge, setChallenge] = useState<StepUpChallenge | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const kept = useRef<StepUpChallenge | null>(null);
  const issuingNow = useRef(false);

  async function issue() {
    if (issuingNow.current) return;
    issuingNow.current = true;
    setIssuing(true);
    setError(null);
    setCodeError(null);
    setOtp("");
    try {
      const sent = await api<{ challengeId: string; expiresAt: string }>("/vendor/step-up", { method: "POST", body: { action: "VENDOR_ONBOARDING_SUBMIT" } });
      const next = { challengeId: sent.challengeId, expiresAt: sent.expiresAt, version };
      kept.current = next;
      setChallenge(next);
    } catch (cause) {
      // A refused or failed request leaves the code that was already sent in place: it may still work.
      setError(cause instanceof ApiError ? cause.message : "We could not send the code. Try again.");
    } finally {
      issuingNow.current = false;
      setIssuing(false);
    }
  }

  // Opening asks for a code only when there is none that still fits. Closing keeps it.
  useEffect(() => {
    void Promise.resolve().then(() => {
      if (!open) {
        setOtp("");
        setError(null);
        setCodeError(null);
        return;
      }
      const usable = reusableChallenge(kept.current, version, Date.now());
      if (usable) setChallenge(usable);
      else void issue();
    });
    // issue reads the current version; the effect runs when the window opens or the version changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, version]);

  // Whether the code has expired is decided when the window opens and by the server's answer.
  const active = challenge && challenge.version === version ? challenge : null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!active) return;
    if (!/^\d{6}$/.test(otp.trim())) {
      setCodeError("Enter the 6-digit code from your email.");
      return;
    }
    setBusy(true);
    setError(null);
    setCodeError(null);
    try {
      await onConfirm({ challengeId: active.challengeId, otp: otp.trim() });
    } catch (cause) {
      const message = cause instanceof ApiError ? cause.message : "Something went wrong. Please try again.";
      // A wrong or used-up code (the server answers 401) is fixed next to the field; anything else is shown above it.
      if (cause instanceof ApiError && cause.status === 401) setCodeError(message);
      else setError(message);
    } finally {
      setOtp("");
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
            {active
              ? `We emailed a 6-digit code${email ? ` to ${email}` : ""}. Enter it to send your application. The code only works for the application as it is now.`
              : issuing
                ? "We are sending you a 6-digit code by email."
                : "We could not send a code yet. Choose Send a new code."}
          </p>
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          {active && !checkReady ? (
            <Notice tone="warning" title="Complete the security check again" role="status">
              <p>The check is used up each time you try. Close this window, complete the check again, then choose Send application. Your code stays valid, so you do not need a new one.</p>
              <Button variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
                Close and complete the check
              </Button>
            </Notice>
          ) : null}
          <form className={styles.stack} onSubmit={submit} noValidate>
            <TextField
              id="step-up-code"
              label="6-digit code"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={otp}
              disabled={!active || busy}
              onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
              error={codeError}
            />
            <div className={styles.actions}>
              <Button type="submit" busy={busy} busyLabel="Sending your application" disabled={!active || issuing || !checkReady}>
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
