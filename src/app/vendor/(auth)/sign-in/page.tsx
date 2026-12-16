"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { VendorAuthFrame } from "@/components/vendor/VendorAuthFrame";
import { hasPasswordResetNotice, PASSWORD_RESET_NOTICE } from "@/lib/staff-password";
import { vendorAuthClient } from "@/lib/supabase-browser";
import styles from "@/components/vendor/Vendor.module.css";

// Seller sign-in. Shop owners create their account on /sell; the e-mail confirmation link
// brings them here. Two-step verification follows on /vendor/mfa once an authenticator exists.
export default function VendorSignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetDone, setResetDone] = useState(false);

  useEffect(() => {
    if (!hasPasswordResetNotice(window.location.search)) return;
    window.history.replaceState(window.history.state, "", window.location.pathname);
    let active = true;
    void Promise.resolve().then(() => {
      if (active) setResetDone(true);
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
