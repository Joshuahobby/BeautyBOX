"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { GoogleSignInButton } from "./GoogleSignInButton";
import { TurnstileWidget } from "./TurnstileWidget";
import styles from "./Vendor.module.css";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Step 0 of /sell: create the seller account. The shop details come after, in four steps.
 * With Google sign-in switched on (DR-162), the account can be created through Google instead; it then
 * always signs in with Google.
 */
export function SellSignup({ googleEnabled = false }: { googleEnabled?: boolean }) {
  const router = useRouter();
  const [displayName, setDisplayName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [message, setMessage] = useState<string | null>(null);
  const [confirmEmail, setConfirmEmail] = useState<string | null>(null);
  const key = useRef<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const found: Record<string, string> = {};
    if (displayName.trim().length < 2) found.displayName = "Enter your name or your shop's name.";
    if (!EMAIL.test(email.trim())) found.email = "Enter a valid email address.";
    if ([...password].length < 12) found.password = "Use at least 12 characters, with letters and a digit.";
    if (!token) found.turnstileToken = "Complete the security check first.";
    setErrors(found);
    setMessage(null);
    if (Object.keys(found).length) {
      document.getElementById(found.displayName ? "sell-name" : found.email ? "sell-email" : found.password ? "sell-password" : "sell-check")?.focus();
      return;
    }
    setBusy(true);
    key.current ??= newIdempotencyKey();
    try {
      const result = await api<{ status: string; emailConfirmationRequired: boolean }>("/vendor/signup", {
        method: "POST",
        idempotencyKey: key.current,
        body: { displayName: displayName.trim(), email: email.trim(), password, turnstileToken: token },
      });
      key.current = null;
      if (result.emailConfirmationRequired) {
        setConfirmEmail(email.trim());
      } else {
        // The account is signed in already: reload so the server shows the application steps.
        router.refresh();
      }
    } catch (cause) {
      // The check token is single-use, so a fresh one is needed for the next try.
      setToken(null);
      setResetSignal((value) => value + 1);
      if (!(cause instanceof ApiError) || cause.status !== 0) key.current = null;
      if (cause instanceof ApiError) {
        setMessage(cause.message);
        if (cause.fieldErrors.length) setErrors(Object.fromEntries(cause.fieldErrors.map((item) => [item.field, item.message])));
      } else {
        setMessage("Something went wrong. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  if (confirmEmail) {
    return (
      <div className={styles.stack}>
        <Notice tone="success" role="status" title="Check your email to confirm your account">
          <p>We sent a confirmation link to {confirmEmail}. Open it, then sign in to continue your application. Nothing after a few minutes? Check your spam folder.</p>
        </Notice>
        <div>
          <Link href="/vendor/sign-in" className={styles.actionLink}>Go to sign in</Link>
        </div>
      </div>
    );
  }

  return (
    <form className={styles.stack} onSubmit={submit} noValidate aria-label="Create your seller account">
      {message ? <Notice tone="danger" title={message} role="alert" /> : null}
      {googleEnabled ? (
        <GoogleSignInButton
          purpose="signup"
          onError={setMessage}
          sharedCheck={{
            token,
            onUsed: () => {
              setToken(null);
              setResetSignal((value) => value + 1);
            },
            onMissing: () => {
              setErrors({ turnstileToken: "Complete the security check first." });
              document.getElementById("sell-check")?.focus();
            },
          }}
        />
      ) : null}
      <TextField id="sell-name" label="Your name or shop name" autoComplete="organization" value={displayName} onChange={(e) => setDisplayName(e.target.value)} error={errors.displayName} />
      <TextField id="sell-email" label="Email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} error={errors.email} />
      <TextField
        id="sell-password"
        label="Password"
        type="password"
        autoComplete="new-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        error={errors.password}
        help="At least 12 characters, with letters and a digit. Do not use your email name."
      />
      <div id="sell-check" tabIndex={-1}>
        <TurnstileWidget action="vendor_signup" onToken={setToken} resetSignal={resetSignal} />
        {errors.turnstileToken ? <p role="alert" className="label-text u-danger">{errors.turnstileToken}</p> : null}
      </div>
      <Button type="submit" full busy={busy} busyLabel="Creating your account">
        Create account and start
      </Button>
      <p className="label-text">
        Already applied? <Link href="/vendor/sign-in">Sign in</Link>
      </p>
    </form>
  );
}
