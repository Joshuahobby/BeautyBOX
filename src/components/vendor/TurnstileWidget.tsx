"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { loadTurnstileScript } from "@/lib/turnstile-script";
import { mountTurnstile, observeWidth } from "@/lib/turnstile-widget";
import styles from "./Vendor.module.css";

// The "are you a person?" check that guards vendor sign-up, seller Google sign-in, the application's submission
// and the shopper sign-in page.
//
// Real mode (NEXT_PUBLIC_TURNSTILE_SITE_KEY is set): loads Cloudflare's script and shows its
// challenge. The page's Content-Security-Policy uses 'strict-dynamic', which makes browsers
// ignore the host allow-list and trust only scripts that carry the nonce of the page on screen, so
// the injected <script> takes the nonce of a script the framework already placed on the page (see
// lib/turnstile-script). The nonce is never passed down from the server: after a soft navigation it
// could be one request newer than the page, and the browser would refuse the script.
//
// The check is drawn at the size that fits the frame that holds it, and redrawn at the other size
// when that frame becomes narrower or wider (a phone turned sideways); see lib/turnstile-widget.
// A check that is redrawn starts again: its old token is cleared.
//
// Test mode (no site key, local development and automated tests): no network call is made. The
// check completes by itself with the fixed token the fake verifier accepts, and the buttons let
// a person or a test complete it again or start over.

export type TurnstileAction = "vendor_signup" | "vendor_onboarding" | "vendor_google" | "shopper_login";

const TEST_TOKEN = "test-pass";

type Status = "loading" | "ready" | "done" | "expired" | "error";

const MESSAGE: Record<Status, string> = {
  loading: "Loading the security check…",
  ready: "Complete the security check to continue.",
  done: "Security check complete.",
  expired: "The security check expired. Run it again.",
  error: "The security check could not load. Check your connection, then try again.",
};

export function TurnstileWidget({
  action,
  onToken,
  resetSignal = 0,
}: {
  action: TurnstileAction;
  /** Called with the one-use token, or null when it is used up, expires or fails. */
  onToken: (token: string | null) => void;
  /** Change this number to throw away a used token and show a fresh check. */
  resetSignal?: number;
}) {
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  return siteKey ? (
    <CloudflareCheck siteKey={siteKey} action={action} onToken={onToken} resetSignal={resetSignal} />
  ) : (
    <TestCheck onToken={onToken} resetSignal={resetSignal} />
  );
}

function CheckFrame({ status, children, actions }: { status: Status; children?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className={styles.check} role="group" aria-label="Security check">
      {children}
      <p className={styles.checkStatus} role="status" aria-live="polite">
        {MESSAGE[status]}
      </p>
      {actions ? <div className={styles.row}>{actions}</div> : null}
    </div>
  );
}

function TestCheck({ onToken, resetSignal }: { onToken: (token: string | null) => void; resetSignal: number }) {
  const [status, setStatus] = useState<Status>("loading");
  const report = useRef(onToken);
  useEffect(() => {
    report.current = onToken;
  }, [onToken]);

  // Completes by itself on first show and again whenever the page asks for a fresh check.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setStatus("done");
      report.current(TEST_TOKEN);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [resetSignal]);

  return (
    <CheckFrame
      status={status}
      actions={
        <>
          <Button
            variant="secondary"
            onClick={() => {
              setStatus("done");
              onToken(TEST_TOKEN);
            }}
          >
            Complete security check
          </Button>
          <Button
            variant="quiet"
            onClick={() => {
              setStatus("ready");
              onToken(null);
            }}
          >
            Start the check again
          </Button>
        </>
      }
    />
  );
}

function CloudflareCheck({
  siteKey,
  action,
  onToken,
  resetSignal,
}: {
  siteKey: string;
  action: TurnstileAction;
  onToken: (token: string | null) => void;
  resetSignal: number;
}) {
  const container = useRef<HTMLDivElement>(null);
  const mounted = useRef<ReturnType<typeof mountTurnstile> | null>(null);
  const report = useRef(onToken);
  const [status, setStatus] = useState<Status>("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    report.current = onToken;
  }, [onToken]);

  useEffect(() => {
    let active = true;
    const target = container.current;
    if (!target) return;
    loadTurnstileScript()
      .then((turnstile) => {
        const frame = container.current;
        if (!active || !frame) return;
        mounted.current = mountTurnstile({
          turnstile,
          element: frame,
          measure: () => frame.getBoundingClientRect().width,
          observe: (callback) => observeWidth(frame, callback),
          params: {
            sitekey: siteKey,
            action,
            callback: (token: string) => {
              setStatus("done");
              report.current(token);
            },
            "expired-callback": () => {
              setStatus("expired");
              report.current(null);
            },
            "timeout-callback": () => {
              setStatus("expired");
              report.current(null);
            },
            "error-callback": () => {
              setStatus("error");
              report.current(null);
            },
          },
          onToken: (token) => report.current(token),
          onStatus: setStatus,
        });
      })
      .catch(() => {
        if (!active) return;
        setStatus("error");
        report.current(null);
      });
    return () => {
      active = false;
      mounted.current?.dispose();
      mounted.current = null;
    };
  }, [siteKey, action, attempt]);

  // A used token is thrown away and a fresh check shown.
  useEffect(() => {
    if (resetSignal === 0) return;
    mounted.current?.reset();
    const timer = window.setTimeout(() => {
      setStatus("ready");
      report.current(null);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [resetSignal]);

  const retry = useCallback(() => {
    report.current(null);
    setStatus("loading");
    setAttempt((value) => value + 1);
  }, []);

  return (
    <CheckFrame
      status={status}
      actions={
        status === "error" || status === "expired" ? (
          <Button variant="secondary" onClick={retry}>
            Try the security check again
          </Button>
        ) : null
      }
    >
      <div ref={container} className={styles.checkFrame} />
    </CheckFrame>
  );
}
