"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { api, ApiError } from "@/lib/api-client";
import { shopperAuthClient, vendorAuthClient } from "@/lib/supabase-browser";
import { TurnstileWidget, type TurnstileAction } from "./TurnstileWidget";
import styles from "./GoogleSignInButton.module.css";

// Seller Google sign-in (DR-162). Rendered only when the server says VENDOR_GOOGLE_SIGN_IN is on. Once
// the security check passes, the server issues a sign-in intent and the browser goes to Google through
// Supabase, which brings it back to /vendor/auth/callback. A seller who signed up with an e-mail and
// password keeps using the password: the callback refuses Google for that account.
//
// The form around the button shows its errors in its own notice (one error notice per form):
//   - sign-in: the button shows its own security check after the tap (the form has none);
//   - sign-up (/sell): the button uses the form's check, so the form has one check.
//
// The shopper sign-in page (/login, DR-199) uses the same button with the form's check. It has its own
// intent, its own way back (/login/google/callback) and no Supabase session: see FLOWS.

type Stage = "idle" | "check" | "going";
type Purpose = "signin" | "signup" | "shopper";

const FLOWS: Record<Purpose, { intent: string; callback: string; action: TurnstileAction; client: typeof vendorAuthClient; or: string }> = {
  signin: { intent: "/vendor/oauth/intent", callback: "/vendor/auth/callback", action: "vendor_google", client: vendorAuthClient, or: "or use your email" },
  signup: { intent: "/vendor/oauth/intent", callback: "/vendor/auth/callback", action: "vendor_signup", client: vendorAuthClient, or: "or use your email" },
  shopper: { intent: "/account/google/intent", callback: "/login/google/callback", action: "shopper_login", client: shopperAuthClient, or: "or sign in with email" },
};

const UNAVAILABLE = "Google sign-in is unavailable right now. Try again shortly.";

type SharedCheck = {
  /** The form's current check token, or null while the check is not done. */
  token: string | null;
  /** The token has been sent (it is single-use) or is missing: the form shows a fresh check. */
  onUsed: () => void;
  /** No token yet: the form points the seller at its check. */
  onMissing: () => void;
};

export function GoogleSignInButton({
  purpose,
  onError,
  sharedCheck,
}: {
  purpose: Purpose;
  onError: (message: string | null) => void;
  sharedCheck?: SharedCheck;
}) {
  const flow = FLOWS[purpose];
  const [stage, setStage] = useState<Stage>("idle");
  const current = useRef<Stage>("idle");

  function move(next: Stage) {
    current.current = next;
    setStage(next);
  }

  // Back from Google's page, the browser may restore this page as it was left: busy. Start again.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) {
        current.current = "idle";
        setStage("idle");
      }
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  async function continueWith(token: string) {
    move("going");
    onError(null);
    let spent = false;
    try {
      // Serialize the shared intent cookie and PKCE verifier across tabs. Sellers and shoppers share the
      // verifier's cookie, so they share this lock too.
      const start = async () => {
        const { attempt } = await api<{ attempt: string }>(flow.intent, {
          method: "POST",
          body: purpose === "shopper" ? { turnstileToken: token } : { purpose, turnstileToken: token },
        });
        spent = true;
        sharedCheck?.onUsed();
        const callback = new URL(flow.callback, window.location.origin);
        callback.searchParams.set("attempt", attempt);
        const { error } = await flow.client().auth.signInWithOAuth({
          provider: "google",
          options: { redirectTo: callback.href },
        });
        if (error) throw error;
      };
      if (navigator.locks) await navigator.locks.request("beautybox:vendor-google", start);
      else await start();
      // The browser is on its way to Google; the button stays busy until the page changes.
    } catch (cause) {
      // The check token was used up: the next tap needs a fresh check.
      move("idle");
      if (!spent) sharedCheck?.onUsed();
      onError(cause instanceof ApiError && cause.status !== 0 ? cause.message : UNAVAILABLE);
    }
  }

  function tap() {
    if (current.current !== "idle") return;
    onError(null);
    if (!sharedCheck) {
      move("check");
      return;
    }
    if (!sharedCheck.token) {
      sharedCheck.onMissing();
      return;
    }
    current.current = "check";
    void continueWith(sharedCheck.token);
  }

  return (
    <>
      <Button variant="secondary" full busy={stage === "going"} busyLabel="Opening Google" onClick={tap}>
        Continue with Google
      </Button>
      {!sharedCheck && stage !== "idle" ? (
        <TurnstileWidget
          action={flow.action}
          onToken={(token) => {
            if (token && current.current === "check") void continueWith(token);
          }}
        />
      ) : null}
      <p className={`label-text muted ${styles.or}`}>{flow.or}</p>
    </>
  );
}
