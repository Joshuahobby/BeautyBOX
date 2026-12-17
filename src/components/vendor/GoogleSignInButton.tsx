"use client";

import { useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError } from "@/lib/api-client";
import { vendorAuthClient } from "@/lib/supabase-browser";
import { TurnstileWidget } from "./TurnstileWidget";
import styles from "./GoogleSignInButton.module.css";

// Seller Google sign-in (DR-162). Rendered only when the server says VENDOR_GOOGLE_SIGN_IN is on. A tap
// shows the security check; once it passes, the server issues a sign-in intent and the browser goes to
// Google through Supabase, which brings it back to /vendor/auth/callback. A seller who signed up with an
// e-mail and password keeps using the password: the callback refuses Google for that account.

type Stage = "idle" | "check" | "going";

const UNAVAILABLE = "Google sign-in is unavailable right now. Try again shortly.";

export function GoogleSignInButton({ purpose }: { purpose: "signin" | "signup" }) {
  const [stage, setStage] = useState<Stage>("idle");
  const [error, setError] = useState<string | null>(null);
  const current = useRef<Stage>("idle");

  function move(next: Stage) {
    current.current = next;
    setStage(next);
  }

  async function continueWith(token: string) {
    if (current.current !== "check") return;
    move("going");
    try {
      await api<{ status: string }>("/vendor/oauth/intent", { method: "POST", body: { purpose, turnstileToken: token } });
      const { error: oauthError } = await vendorAuthClient().auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: `${window.location.origin}/vendor/auth/callback` },
      });
      if (oauthError) throw oauthError;
      // The browser is on its way to Google; the button stays busy until the page changes.
    } catch (cause) {
      // The check token was used up: the next tap shows a fresh check.
      move("idle");
      setError(cause instanceof ApiError && cause.status !== 0 ? cause.message : UNAVAILABLE);
    }
  }

  return (
    <>
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}
      <Button
        variant="secondary"
        full
        busy={stage === "going"}
        busyLabel="Opening Google"
        onClick={() => {
          if (current.current !== "idle") return;
          setError(null);
          move("check");
        }}
      >
        Continue with Google
      </Button>
      {stage !== "idle" ? (
        <TurnstileWidget action="vendor_google" onToken={(token) => (token ? void continueWith(token) : undefined)} />
      ) : null}
      <p className={`label-text muted ${styles.or}`}>or use your email</p>
    </>
  );
}
