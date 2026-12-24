"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CODE_REQUIRED, CODE_SENT, CODE_SENT_AGAIN, CodeField, errorText, focusSoon, ResendButton, useWait, type SentCode } from "@/components/account/CodeField";
import styles from "@/components/account/Account.module.css";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { GoogleSignInButton } from "@/components/vendor/GoogleSignInButton";
import { TurnstileWidget } from "@/components/vendor/TurnstileWidget";
import { api, ApiError } from "@/lib/api-client";
import { waitText } from "@/lib/shopper-account";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CHECK_FIRST = "Complete the security check, then try again.";

/** What a return from Google can say, each with a way on. The words come from here, never from the address. */
const RETURNED: Record<string, { title: string; body: string }> = {
  "staff-address": {
    title: "This Google address belongs to a BeautyBOX staff account.",
    body: "Use another Google account or e-mail address to shop with an account.",
  },
  "not-allowed": {
    title: "We could not sign you in with that Google account.",
    body: "Use an e-mailed code instead.",
  },
  restart: {
    title: "That Google sign-in is no longer valid.",
    body: "Start again from here, or use an e-mailed code.",
  },
  cancelled: {
    title: "You did not finish signing in with Google.",
    body: "Try again, or use an e-mailed code.",
  },
  unavailable: {
    title: "Google sign-in is not available at the moment.",
    body: "Use an e-mailed code instead.",
  },
};

/** Survives a reload: the code's id and its expiry only, never the e-mail address or the code. */
type Saved = { codeId: string; expiresAt: string };

function readSaved(key: string): Saved | null {
  try {
    const saved = JSON.parse(window.sessionStorage.getItem(key) ?? "null") as Saved | null;
    return saved && typeof saved.codeId === "string" && new Date(saved.expiresAt).getTime() > Date.now() ? saved : null;
  } catch {
    return null;
  }
}

function writeSaved(key: string, saved: Saved | null) {
  try {
    if (saved) window.sessionStorage.setItem(key, JSON.stringify(saved));
    else window.sessionStorage.removeItem(key);
  } catch {
    // The code still works; it only does not survive a reload.
  }
}

function guestHref(next: string) {
  if (next === "/account") return "/shop";
  return next.startsWith("/orders/") ? "/order-access" : next;
}

export function LoginForm({ next, google, connect, returned }: { next: string; google: boolean; connect: boolean; returned: string | null }) {
  const purpose = connect ? "CONNECT_GOOGLE" : "SIGN_IN";
  const savedKey = connect ? "bb_code_connect" : "bb_code_login";
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [sent, setSent] = useState<Saved | null>(null);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const [wait, startWait] = useWait();
  const lock = useRef(false);
  const [back] = useState(returned && Object.hasOwn(RETURNED, returned) ? RETURNED[returned]! : null);

  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (!active) return;
      // Reached without a page load, the security check could not run here: load the page itself.
      const loaded = performance.getEntriesByType("navigation")[0]?.name;
      if (loaded && new URL(loaded).pathname !== "/login") {
        window.location.replace(window.location.href);
        return;
      }
      if (returned) {
        // A reload should not repeat Google's answer.
        const url = new URL(window.location.href);
        url.searchParams.delete("error");
        window.history.replaceState(null, "", url.pathname + url.search);
      }
      const saved = readSaved(savedKey);
      if (saved) setSent(saved);
    });
    return () => {
      active = false;
    };
  }, [returned, savedKey]);

  /** Asks for a code. The security check is single-use, so every answer needs a fresh one. */
  async function send(check: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(null);
    setEmailError(null);
    try {
      const answer = await api<SentCode>("/account/codes", {
        method: "POST",
        body: connect ? { purpose, turnstileToken: check } : { email: email.trim(), turnstileToken: check },
      });
      const saved = { codeId: answer.codeId, expiresAt: answer.expiresAt };
      writeSaved(savedKey, saved);
      setSent(saved);
      setCode("");
      setCodeError(null);
      setAgain(sent !== null);
      startWait(answer.resendAfterSeconds);
      focusSoon("sign-in-code");
    } catch (e) {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.field === "email") : undefined;
      if (field) {
        setEmailError(field.message);
        focusSoon("sign-in-email");
      } else setError(errorText(e));
      if (e instanceof ApiError && e.retryAfterSeconds) startWait(e.retryAfterSeconds);
    } finally {
      lock.current = false;
      setBusy(false);
      setResending(false);
      setToken(null);
      setChecks((n) => n + 1);
    }
  }

  function askForCode(event: React.FormEvent) {
    event.preventDefault();
    if (!connect && !EMAIL_PATTERN.test(email.trim())) {
      setEmailError("Enter your e-mail address, for example name@example.com.");
      focusSoon("sign-in-email");
      return;
    }
    if (!token) {
      setError(CHECK_FIRST);
      return;
    }
    void send(token);
  }

  async function signIn(event: React.FormEvent) {
    event.preventDefault();
    if (!sent || lock.current) return;
    if (code.length !== 6) {
      setCodeError(CODE_REQUIRED);
      focusSoon("sign-in-code");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError(null);
    setCodeError(null);
    try {
      await api("/account/session", { method: "POST", body: { codeId: sent.codeId, code, purpose } });
      writeSaved(savedKey, null);
      // A full page load, so every part of the shop starts signed in.
      window.location.replace(next);
    } catch (e) {
      lock.current = false;
      setBusy(false);
      if (e instanceof ApiError && e.reason === "PROOF_REJECTED") {
        setCodeError(e.message);
        focusSoon("sign-in-code");
      } else setError(errorText(e));
    }
  }

  function startOver() {
    writeSaved(savedKey, null);
    setSent(null);
    setResending(false);
    setCode("");
    setCodeError(null);
    setError(null);
    setAgain(false);
    focusSoon("sign-in-email");
  }

  const guest = (
    <ButtonLink href={guestHref(next)} variant="quiet" full>
      Continue as guest
    </ButtonLink>
  );

  if (sent)
    return (
      <div className={styles.card}>
        <h1 className={styles.title}>Enter your code</h1>
        <p className={styles.desc} role="status">
          {again ? CODE_SENT_AGAIN : CODE_SENT}
        </p>
        <form className={styles.form} onSubmit={signIn} noValidate>
          <CodeField
            id="sign-in-code"
            value={code}
            onChange={(value) => {
              setCode(value);
              setCodeError(null);
            }}
            error={codeError}
          />
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          <Button type="submit" full busy={busy && !resending} busyLabel="Signing you in">
            {connect ? "Connect Google and sign in" : "Sign in"}
          </Button>
        </form>
        <div className={styles.form}>
          {resending ? (
            // A completed check sends the new code by itself.
            <TurnstileWidget action="shopper_login" onToken={(value) => (value ? void send(value) : undefined)} />
          ) : (
            <ResendButton
              wait={wait}
              busy={busy && resending}
              onClick={() => {
                // After a reload the page no longer knows the address: ask for it again.
                if (connect || email) setResending(true);
                else startOver();
              }}
            />
          )}
          {connect ? null : (
            <Button variant="quiet" full onClick={startOver}>
              Use another e-mail address
            </Button>
          )}
          {guest}
        </div>
      </div>
    );

  return (
    <div className={styles.card}>
      <h1 className={styles.title}>{connect ? "Connect Google to your account" : "Sign in or create an account"}</h1>
      <p className={styles.desc}>
        {connect
          ? "You already have an account with this e-mail address. To make sure that it is yours, we send one 6-digit code to the address. After that, Google signs you in directly."
          : "Keep your orders, delivery addresses and favourites in one place. No password: we e-mail you a 6-digit code."}
      </p>
      {back ? (
        <Notice tone="warning" title={back.title} role="status">
          <p>{back.body}</p>
        </Notice>
      ) : null}
      <form className={styles.form} onSubmit={askForCode} noValidate>
        {google && !connect ? (
          <GoogleSignInButton
            purpose="shopper"
            onError={setError}
            sharedCheck={{
              token,
              onUsed: () => {
                setToken(null);
                setChecks((n) => n + 1);
              },
              onMissing: () => setError(CHECK_FIRST),
            }}
          />
        ) : null}
        {connect ? null : (
          <TextField
            id="sign-in-email"
            label="E-mail address"
            type="email"
            inputMode="email"
            autoComplete="email"
            maxLength={254}
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
              setEmailError(null);
              // The wait belongs to the address before: a corrected one can be sent a code at once.
              startWait(0);
            }}
            error={emailError}
          />
        )}
        <TurnstileWidget action="shopper_login" onToken={setToken} resetSignal={checks} />
        {error ? <Notice tone="danger" title={error} role="alert" /> : null}
        <Button type="submit" full busy={busy} busyLabel="Sending the code" disabled={wait > 0}>
          <span className="tabular">{wait > 0 ? `Try again in ${waitText(wait)}` : "E-mail me a code"}</span>
        </Button>
      </form>
      {guest}
      <p className="label-text muted">
        You never need an account to buy. <Link href="/help/privacy">How we use your details</Link>
      </p>
    </div>
  );
}
