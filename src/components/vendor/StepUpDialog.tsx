"use client";

import { useEffect, useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError } from "@/lib/api-client";
import type { VendorBundleInput, VendorOfferInput } from "@/server/http/vendor-schemas";
import { PROMOTION_COPY } from "./labels";
import {
  challengeHeldWhileIssuing,
  checkStepUpSubmit,
  msUntilExpiry,
  reusableChallenge,
  STEP_UP_CHECK_AGAIN,
  STEP_UP_CODE_EXPIRED,
  stepUpFocusTarget,
  stepUpSendingMessage,
  type StepUpChallenge,
} from "@/lib/vendor-onboarding-form";
import styles from "./Vendor.module.css";

/**
 * Last check before the application is sent: an e-mailed 6-digit code, tied to this shop and the
 * version being sent. The code is never shown by the server; the person types it here and the
 * parent sends it with the application.
 *
 * The code that was sent is kept while the application stays the same and the code has not
 * expired, even when the window is closed and opened again. The server waits a minute between
 * codes but allows five tries on one code, so a mistyped digit must not cost a new code. After a
 * reload or an evicted tab the server is asked which code is still open before a new one.
 *
 * A code that cannot be used is never left in place: it is cleared before a replacement is asked
 * for and again the moment it expires, so a failed replacement request leaves nothing to send.
 */
export function StepUpDialog({
  promotion,
  open,
  sellerId,
  onSessionError,
  onOpenChange,
  email,
  version,
  draftGeneration = 0,
  checkReady,
  onConfirm,
  onCloseAutoFocus,
}: {
  promotion?: { payload: VendorOfferInput | VendorBundleInput; preview: React.ReactNode };
  open: boolean;
  sellerId: string;
  onSessionError: (error: ApiError) => void;
  onOpenChange: (open: boolean) => void;
  /** Where the code was sent, shown so the person knows which inbox to open. */
  email: string | null;
  /** The version of the application the code is tied to. A different version needs a new code. */
  version: number;
  /** Changes when the draft is replaced by a reload: the code sent for the old draft is dropped. */
  draftGeneration?: number;
  /** False once the one-use security check has been spent and must be completed again. */
  checkReady: boolean;
  /**
   * Sends the application with the code. Resolve when the dialog has nothing more to say (the page
   * shows the outcome itself); throw an ApiError to show a wrong or used-up code next to the field.
   */
  onConfirm: (proof: { challengeId: string; otp: string }) => Promise<void>;
  /** Where the cursor goes as the window closes; call preventDefault to keep it off the opener (Radix). */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const [challenge, setChallenge] = useState<StepUpChallenge | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState(false);
  const [issuing, setIssuing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  // True once the code ran out: the field says why it cannot be used until a new code is sent.
  const [expired, setExpired] = useState(false);
  const kept = useRef<StepUpChallenge | null>(null);
  const issuingNow = useRef(false);

  /** Drops the code for good, so nothing can send it. */
  function discardChallenge() {
    kept.current = null;
    setChallenge(null);
  }

  /** The code already open for this draft, if the server can say. Not knowing is the same as none. */
  async function openChallenge(): Promise<StepUpChallenge | null> {
    if (promotion) return null;
    try {
      return (await api<{ challenge: StepUpChallenge | null }>(`/vendor/step-up/active?action=VENDOR_ONBOARDING_SUBMIT&expectedSellerId=${encodeURIComponent(sellerId)}`)).challenge;
    } catch (cause) {
      if (cause instanceof ApiError && (cause.code === "ACCOUNT_CHANGED" || cause.status === 401)) throw cause;
      return null;
    }
  }

  async function newChallenge(): Promise<StepUpChallenge> {
    const body = promotion
      ? { action: "VENDOR_STEEP_DISCOUNT", expectedSellerId: sellerId, payload: promotion.payload }
      : { action: "VENDOR_ONBOARDING_SUBMIT", expectedSellerId: sellerId };
    const sent = await api<{ challengeId: string; expiresAt: string }>("/vendor/step-up", { method: "POST", body });
    return { challengeId: sent.challengeId, expiresAt: sent.expiresAt, version };
  }

  /** Asks for a code. A resend by choice keeps the earlier code only while it can still be used. */
  async function issue(explicitResend: boolean) {
    if (issuingNow.current) return;
    issuingNow.current = true;
    setIssuing(true);
    setError(null);
    setCodeError(null);
    setOtp("");
    // Cleared before the request: if it is refused or fails, an expired or outdated code must not remain.
    const held = challengeHeldWhileIssuing(kept.current, version, Date.now(), explicitResend);
    kept.current = held;
    setChallenge(held);
    try {
      // A reload forgets the code that was sent; a resend by choice always asks for a new one.
      const found = explicitResend ? null : reusableChallenge(await openChallenge(), version, Date.now());
      const next = found ?? (await newChallenge());
      kept.current = next;
      setChallenge(next);
      setExpired(false);
    } catch (cause) {
      if (cause instanceof ApiError && (cause.code === "ACCOUNT_CHANGED" || cause.status === 401)) onSessionError(cause);
      // A refused or failed request leaves only a code that was still usable before it (a resend by choice).
      setError(cause instanceof ApiError ? cause.message : "We could not send the code. Try again.");
      // The kept code may have run out while the request was out (its timer does not judge a code being
      // replaced): it is dropped now, and the field says why.
      if (kept.current && !reusableChallenge(kept.current, version, Date.now())) {
        discardChallenge();
        setExpired(true);
      }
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
      if (usable) {
        setChallenge(usable);
        setExpired(false);
      } else void issue(false);
    });
    // issue reads the current version; the effect runs when the window opens or the version changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, version]);

  // A reload replaced the draft: the code sent for the old one is not kept.
  const seenGeneration = useRef(draftGeneration);
  useEffect(() => {
    if (seenGeneration.current === draftGeneration) return;
    seenGeneration.current = draftGeneration;
    kept.current = null;
    void Promise.resolve().then(() => {
      setChallenge(null);
      setOtp("");
      setError(null);
      setCodeError(null);
      setExpired(false);
    });
  }, [draftGeneration]);

  const active = challenge && challenge.version === version ? challenge : null;

  // A code that runs out while the window is open stops being usable at that moment. (A closed window is
  // checked again when it opens, and a code being replaced is not judged.)
  useEffect(() => {
    if (!open) return;
    const wait = msUntilExpiry(active, Date.now());
    if (wait === null) return;
    const expire = () => {
      if (issuingNow.current) return;
      kept.current = null;
      setChallenge(null);
      setOtp("");
      setCodeError(null);
      setError(STEP_UP_CODE_EXPIRED);
      setExpired(true);
    };
    if (wait <= 0) {
      const timer = window.setTimeout(expire, 0);
      return () => window.clearTimeout(timer);
    }
    const timer = window.setTimeout(expire, wait);
    return () => window.clearTimeout(timer);
  }, [active, open]);

  // After a wrong code the cursor goes where the seller can act: the field, or the way to the new check.
  const focusTarget = stepUpFocusTarget({ hasCodeError: Boolean(codeError), active: Boolean(active), checkReady });
  useEffect(() => {
    if (busy) return;
    const id = focusTarget === "code" ? "step-up-code" : focusTarget === "close" ? "step-up-close" : null;
    if (!id) return;
    const timer = window.setTimeout(() => document.getElementById(id)?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [focusTarget, busy, codeError]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    // The last look is taken now, not when the window opened.
    const check = checkStepUpSubmit(active, version, otp, Date.now());
    if (!check.ok) {
      if (check.reason === "format") setCodeError(check.message);
      else {
        discardChallenge();
        setOtp("");
        setError(check.message);
      }
      return;
    }
    setBusy(true);
    setError(null);
    setCodeError(null);
    try {
      await onConfirm(check.proof);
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
        <Dialog.Content className={styles.dialog} aria-describedby="step-up-description" onCloseAutoFocus={onCloseAutoFocus}>
          <Dialog.Title className="section-title">Confirm it is you</Dialog.Title>
          <div id="step-up-description">
            {promotion?.preview}
            {active ? (
              <>
                <p>{promotion ? PROMOTION_COPY.code : "Enter the code to send your application. It only works for the application as it is now."}</p>
                <p>{stepUpSendingMessage(email)}</p>
              </>
            ) : (
              <p>{issuing ? "Getting your 6-digit code." : expired ? "Your last code has expired." : "There is no code to use yet. Choose Send a new code."}</p>
            )}
          </div>
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          {active && !checkReady ? (
            <Notice tone="warning" title="Complete the security check again" role="status">
              <p>{STEP_UP_CHECK_AGAIN}</p>
              <Button id="step-up-close" variant="secondary" onClick={() => onOpenChange(false)} disabled={busy}>
                Close and complete the check
              </Button>
            </Notice>
          ) : null}
          {/* The field's own message is not a live region, so a wrong code is announced here, once. */}
          {codeError ? (
            <p className="visually-hidden" role="alert">
              {codeError}
            </p>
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
              help={!active && expired && !issuing ? STEP_UP_CODE_EXPIRED : undefined}
            />
            <div className={styles.actions}>
              <Button type="submit" busy={busy} busyLabel={promotion ? PROMOTION_COPY.saving : "Sending your application"} disabled={!active || issuing || !checkReady}>
                {promotion ? PROMOTION_COPY.verify : "Send application"}
              </Button>
              <Button variant="secondary" onClick={() => void issue(true)} busy={issuing} busyLabel="Sending a code" disabled={busy}>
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
