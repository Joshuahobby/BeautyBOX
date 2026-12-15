"use client";

import Link from "next/link";
import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { VendorAuthFrame } from "@/components/vendor/VendorAuthFrame";
import { vendorAuthClient } from "@/lib/supabase-browser";
import styles from "@/components/vendor/Vendor.module.css";

// Seller password reset, step 1: an e-mailed one-time link opens /vendor/reset-password. The
// page answers the same whether or not the address belongs to a seller account.
export default function VendorForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const address = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      setError("Enter the email address of your seller account.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { error: resetError } = await vendorAuthClient().auth.resetPasswordForEmail(address, {
        redirectTo: `${window.location.origin}/vendor/reset-password`,
      });
      if (resetError?.code === "over_request_rate_limit") {
        setError("Too many requests from this network. Wait a few minutes, then try again.");
        return;
      }
      // Any other limit is per address and so only hits real accounts: answer as sent.
      if (resetError && resetError.status !== 429) throw resetError;
      setSent(true);
    } catch {
      setError("Password reset is unavailable right now. Try again shortly.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <VendorAuthFrame title="Reset your password">
      <form className={styles.stack} onSubmit={submit} noValidate>
        {sent ? (
          <Notice
            role="status"
            title="Check your email"
            actions={
              <Button variant="secondary" type="button" onClick={() => setSent(false)}>
                Send another link
              </Button>
            }
          >
            <p>
              If {email.trim()} belongs to a seller account, a reset link is on its way. Open it in this browser: it works once and expires soon. Nothing after a few minutes? Check spam or wait a little longer
              before asking for another link.
            </p>
          </Notice>
        ) : (
          <>
            <p className={styles.lead}>Enter the email address of your seller account. We will email you a link to choose a new password.</p>
            {error ? <Notice tone="danger" title={error} role="alert" /> : null}
            <TextField id="vendor-reset-email" label="Email" type="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
            <Button type="submit" full busy={busy} busyLabel="Sending">
              Email me a reset link
            </Button>
          </>
        )}
        <p className="label-text">
          <Link href="/vendor/sign-in">Back to sign in</Link>
        </p>
      </form>
    </VendorAuthFrame>
  );
}
