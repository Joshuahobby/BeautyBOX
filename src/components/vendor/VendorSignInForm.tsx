"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { GoogleSignInButton } from "./GoogleSignInButton";
import { VendorAuthFrame } from "./VendorAuthFrame";
import { hasPasswordResetNotice, PASSWORD_RESET_NOTICE } from "@/lib/staff-password";
import { vendorAuthClient } from "@/lib/supabase-browser";
import styles from "./Vendor.module.css";

/** Why the Google callback or a seller page sent the seller back here (the fixed ?error= values). */
const RETURN_NOTICE: Record<string, { tone: "info" | "warning" | "danger"; title: string; body: string }> = {
  "no-account": {
    tone: "warning",
    title: "No seller account uses this Google account",
    body: "To sell on BeautyBOX, apply first: while applications are open, you can apply with this Google account on the Apply to sell page. If you applied with an e-mail and password, sign in with those below.",
  },
  "use-password": {
    tone: "warning",
    title: "This account uses an e-mail and password",
    body: "Sign in with your e-mail and password. Your seller account was created with them, so Google cannot open it.",
  },
  "use-google": {
    tone: "warning",
    title: "This account uses Google",
    body: "Sign in with Google. Your seller account was created with Google, so use Continue with Google.",
  },
  restart: {
    tone: "warning",
    title: "Start Google sign-in again",
    body: "This attempt has expired or was replaced. Finish in the most recent tab or start again here.",
  },
  cancelled: {
    tone: "info",
    title: "Google sign-in was cancelled",
    body: "You can try again, or sign in with your e-mail and password.",
  },
  "not-allowed": {
    tone: "danger",
    title: "This Google account cannot be used to sign in as a seller",
    body: "Sign in with your seller e-mail and password, or contact BeautyBOX support.",
  },
  unavailable: {
    tone: "danger",
    title: "Google sign-in is unavailable right now",
    body: "Try again shortly, or sign in with your e-mail and password.",
  },
};

// Seller sign-in. Shop owners create their account on /sell; the e-mail confirmation link
// brings them here. Two-step verification follows on /vendor/mfa once an authenticator exists.
// The Google button shows only when the server has Google sign-in switched on (DR-162).
export function VendorSignInForm({ googleEnabled }: { googleEnabled: boolean }) {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetDone, setResetDone] = useState(false);
  const [returned, setReturned] = useState<string | null>(null);

  useEffect(() => {
    const reason = new URLSearchParams(window.location.search).get("error");
    const known = reason && Object.hasOwn(RETURN_NOTICE, reason) ? reason : null;
    const reset = hasPasswordResetNotice(window.location.search);
    if (!reset && !known) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      if (reset) setResetDone(true);
      if (known) setReturned(known);
    });
    return () => {
      active = false;
    };
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    setResetDone(false);
    setReturned(null);
    try {
      const auth = vendorAuthClient().auth;
      const { error: signInError } = await auth.signInWithPassword({ email: email.trim(), password });
      if (signInError) {
        setError(
          signInError.code === "email_not_confirmed"
            ? "Confirm your e-mail first: open the link we sent when you applied, then sign in."
            : "The email or password is incorrect, or this account is not active.",
        );
        return;
      }
      // An enrolled authenticator has to be proven now; otherwise the workspace can open.
      const { data: level } = await auth.mfa.getAuthenticatorAssuranceLevel();
      router.replace(level?.nextLevel === "aal2" && level.currentLevel !== "aal2" ? "/vendor/mfa" : "/vendor");
      router.refresh();
    } catch {
      setError("Sign-in is unavailable right now. Try again shortly.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <VendorAuthFrame title="Seller sign in">
      <form className={styles.stack} onSubmit={submit} noValidate>
        <p className={styles.lead}>Sign in to continue your shop application or manage your shop.</p>
        {resetDone ? <Notice tone="success" title={PASSWORD_RESET_NOTICE} role="status" /> : null}
        {error ? <Notice tone="danger" title={error} role="alert" /> : null}
        {returned && !error ? (
          <Notice
            tone={RETURN_NOTICE[returned]!.tone}
            title={RETURN_NOTICE[returned]!.title}
            role={RETURN_NOTICE[returned]!.tone === "danger" ? "alert" : "status"}
          >
            <p>{RETURN_NOTICE[returned]!.body}</p>
          </Notice>
        ) : null}
        {googleEnabled ? (
          <GoogleSignInButton
            purpose="signin"
            onError={(message) => {
              setError(message);
              setReturned(null);
            }}
          />
        ) : null}
        <TextField id="vendor-email" label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        <TextField id="vendor-password" label="Password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <Button type="submit" full busy={busy} busyLabel="Signing in">
          Sign in
        </Button>
        <p className="label-text">
          <Link href="/vendor/forgot-password">Forgotten your password?</Link>
        </p>
        <p className="label-text">
          New here? <Link href="/sell">Apply to sell on BeautyBOX</Link>
        </p>
      </form>
    </VendorAuthFrame>
  );
}
