"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import styles from "./Vendor.module.css";

// The "are you a person?" check that guards vendor sign-up and the application's submission.
//
// Real mode (NEXT_PUBLIC_TURNSTILE_SITE_KEY is set): loads Cloudflare's script and shows its
// challenge. The page's Content-Security-Policy uses 'strict-dynamic', which makes browsers
// ignore the host allow-list and trust only scripts that carry this response's nonce, so the
// injected <script> takes that nonce (passed from the server, or read from a script the
// framework already placed on the page).
//
// Test mode (no site key, local development and automated tests): no network call is made. The
// check completes by itself with the fixed token the fake verifier accepts, and the buttons let
// a person or a test complete it again or start over.

export type TurnstileAction = "vendor_signup" | "vendor_onboarding";

type TurnstileApi = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  reset: (widgetId?: string) => void;
  remove: (widgetId?: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const TEST_TOKEN = "test-pass";

type Status = "loading" | "ready" | "done" | "expired" | "error";

let scriptPromise: Promise<TurnstileApi> | null = null;

function loadScript(nonce: string | null): Promise<TurnstileApi> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise<TurnstileApi>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = SCRIPT_URL;
    script.async = true;
    script.defer = true;
    const activeNonce = nonce || document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce || "";
    if (activeNonce) script.nonce = activeNonce;
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : reject(new Error("turnstile missing")));
    script.onerror = () => reject(new Error("turnstile blocked"));
    document.head.appendChild(script);
  }).catch((error) => {
    // Let the next attempt inject the script again.
    scriptPromise = null;
    throw error;
  });
  return scriptPromise;
}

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
  nonce = null,
  resetSignal = 0,
}: {
  action: TurnstileAction;
  /** Called with the one-use token, or null when it is used up, expires or fails. */
  onToken: (token: string | null) => void;
  /** The response's script nonce, from the x-nonce header on the server. */
  nonce?: string | null;
  /** Change this number to throw away a used token and show a fresh check. */
  resetSignal?: number;
}) {
  const siteKey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  return siteKey ? (
    <CloudflareCheck siteKey={siteKey} action={action} onToken={onToken} nonce={nonce} resetSignal={resetSignal} />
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
  nonce,
  resetSignal,
}: {
  siteKey: string;
  action: TurnstileAction;
  onToken: (token: string | null) => void;
  nonce: string | null;
  resetSignal: number;
}) {
  const container = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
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
    loadScript(nonce)
      .then((turnstile) => {
        if (!active || !container.current) return;
        if (widgetId.current) turnstile.remove(widgetId.current);
        widgetId.current = turnstile.render(container.current, {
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
        });
        setStatus("ready");
      })
      .catch(() => {
        if (!active) return;
        setStatus("error");
        report.current(null);
      });
    return () => {
      active = false;
      if (widgetId.current && window.turnstile) window.turnstile.remove(widgetId.current);
      widgetId.current = null;
    };
  }, [siteKey, action, nonce, attempt]);

  // A used token is thrown away and a fresh check shown.
  useEffect(() => {
    if (resetSignal === 0) return;
    if (widgetId.current && window.turnstile) window.turnstile.reset(widgetId.current);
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
