"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { forgetShopper, hinted, holdQuestions, useAccount } from "@/components/account/AccountProvider";
import { CODE_REQUIRED, CodeField, codeSent, errorText, focusSoon, ResendButton, useWait, waitOr, type SentCode } from "@/components/account/CodeField";
import styles from "@/components/account/Account.module.css";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { GoogleSignInButton } from "@/components/vendor/GoogleSignInButton";
import { TurnstileWidget } from "@/components/vendor/TurnstileWidget";
import { api, ApiError, isDefiniteRejection } from "@/lib/api-client";
import { signInHref } from "@/lib/shopper-account";
import { CODE_EXPIRED, codeProblem, forgetCode, keepCode, savedCode } from "@/lib/shopper-codes";
import { newSignIn, signedInHere } from "@/lib/shopper-device";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CHECK_FIRST = "The security check is still loading. Wait a moment, then try again.";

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

/** Back to where they came from, when a guest can open that page. */
function guestHref(next: string, guestOpensOrder: boolean) {
  if (next === "/account") return "/shop";
  return next.startsWith("/orders/") && !guestOpensOrder ? "/order-access" : next;
}

const sameAddress = (one: string, other: string) => one.trim().toLowerCase() === other.trim().toLowerCase();

export function LoginForm({
  next,
  google,
  connect,
  returned,
  guestOpensOrder,
}: {
  next: string;
  google: boolean;
  connect: boolean;
  returned: string | null;
  /** `next` is an order this browser opens without an account. */
  guestOpensOrder: boolean;
}) {
  const purpose = connect ? "CONNECT_GOOGLE" : "SIGN_IN";
  const use = connect ? "connect" : "login";
  const { askAgain } = useAccount();
  const [email, setEmail] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [codeId, setCodeId] = useState<string | null>(null);
  // After a reload the page no longer knows the address: a new code needs it again, and the old one still works.
  const [askingAgain, setAskingAgain] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resending, setResending] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [checks, setChecks] = useState(0);
  const [wait, startWait] = useWait(use);
  // The minute between two codes belongs to one address, so a corrected one can be sent a code at once. A
  // limit, and any wait found after a reload, holds for every address.
  const [waitAddress, setWaitAddress] = useState<string | null>(null);
  const [proofGone, setProofGone] = useState(false);
  const lock = useRef(false);
  const resend = useRef<HTMLDivElement>(null);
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
      const saved = savedCode(use);
      if (saved?.expired) {
        forgetCode(use);
        setError(CODE_EXPIRED);
      } else if (saved) {
        setEmail("");
        setEmailError(null);
        setCodeId(saved.codeId);
      }
    });
    return () => {
      active = false;
    };
  }, [returned, use]);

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
      keepCode(use, answer.codeId);
      setCodeId(answer.codeId);
      setAskingAgain(false);
      setCode("");
      setCodeError(null);
      setAgain(codeId !== null);
      startWait(answer.resendAfterSeconds);
      setWaitAddress(connect ? null : email);
      focusSoon("sign-in-code");
    } catch (e) {
      const field = e instanceof ApiError ? e.fieldErrors.find((f) => f.field === "email") : undefined;
      if (field) {
        setEmailError(field.message);
        focusSoon("sign-in-email");
      } else if (connect && e instanceof ApiError && e.reason === "PROOF_REJECTED") setProofGone(true);
      else setError(errorText(e));
      if (e instanceof ApiError && e.retryAfterSeconds) {
        startWait(e.retryAfterSeconds);
        setWaitAddress(null);
      }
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
    if (!codeId || lock.current) return;
    if (code.length !== 6) {
      setCodeError(CODE_REQUIRED);
      focusSoon("sign-in-code");
      return;
    }
    lock.current = true;
    setBusy(true);
    setError(null);
    setCodeError(null);
    // Somebody signed in here in another tab, or was signed in before: this sign-in replaces theirs.
    const replaces = hinted() || signedInHere();
    const askOn = holdQuestions();
    try {
      await api("/account/session", { method: "POST", body: { codeId, code, purpose } });
      newSignIn();
      forgetCode(use);
      if (replaces) {
        await stopOrderAlerts();
        forgetShopper();
        newSignIn(); // Leaving the earlier sign-in took this one's mark along.
      }
      // A full page load, so every part of the shop starts signed in.
      window.location.replace(next);
    } catch (e) {
      // It may have worked: the next page then finds that what this tab keeps is older.
      if (!isDefiniteRejection(e)) newSignIn();
      askOn();
      void askAgain();
      lock.current = false;
      setBusy(false);
      const wrong = codeProblem(use, e);
      if (wrong) {
        setCodeError(wrong);
        focusSoon("sign-in-code");
      } else setError(errorText(e));
    }
  }

  function takeToken(value: string | null) {
    setToken(value);
    if (value) setError((now) => (now === CHECK_FIRST ? null : now));
  }

  function startOver() {
    forgetCode(use);
    setCodeId(null);
    setResending(false);
    setCode("");
    setCodeError(null);
    setError(null);
    setAgain(false);
    focusSoon("sign-in-email");
  }

  const guest = (
    <ButtonLink href={guestHref(next, guestOpensOrder)} variant="quiet" full>
      Continue as guest
    </ButtonLink>
  );

  const problem = proofGone ? (
    <Notice
      tone="warning"
      title={RETURNED.restart!.title}
      role="alert"
      actions={
        <ButtonLink href={signInHref(next)} reload variant="secondary">
          Use an e-mailed code
        </ButtonLink>
      }
    />
  ) : error ? (
    <Notice tone="danger" title={error} role="alert" />
  ) : null;

  if (codeId && !askingAgain)
    return (
      <div className={styles.card}>
        <h1 className={styles.title}>Enter your code</h1>
        <p id="sign-in-code-sent" className={styles.desc} role="status">
          {codeSent(connect ? null : email.trim() || null, again)}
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
          {problem}
          <Button type="submit" full busy={busy && !resending} busyLabel="Signing you in">
            {connect ? "Connect Google and sign in" : "Sign in"}
          </Button>
        </form>
        <div className={styles.form}>
          <div ref={resend} tabIndex={-1} className={styles.outcome}>
            {resending ? (
              // A completed check sends the new code by itself.
              <TurnstileWidget action="shopper_login" onToken={(value) => (value ? void send(value) : undefined)} />
            ) : (
              <ResendButton
                wait={wait}
                busy={busy && resending}
                onClick={() => {
                  if (connect || email) {
                    // The security check takes this button's place, and the focus stays with it.
                    setResending(true);
                    resend.current?.focus();
                    return;
                  }
                  setError(null);
                  setAskingAgain(true);
                  focusSoon("sign-in-email");
                }}
              />
            )}
          </div>
          {connect ? null : (
            <Button variant="quiet" full onClick={startOver}>
              Use another e-mail address
            </Button>
          )}
          {guest}
        </div>
      </div>
    );

  const waiting = waitAddress === null || sameAddress(waitAddress, email) ? wait : 0;
  return (
    <div className={styles.card}>
      <h1 className={styles.title}>{connect ? "Connect Google to your account" : "Sign in or create an account"}</h1>
      <p className={styles.desc}>
        {connect
          ? "You already have an account with this e-mail address. To make sure that it is yours, we send one 6-digit code to the address. After that, Google signs you in directly."
          : askingAgain
            ? "Enter your e-mail address again to get a new code."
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
            }}
            error={emailError}
          />
        )}
        <TurnstileWidget action="shopper_login" onToken={takeToken} resetSignal={checks} />
        {problem}
        <Button type="submit" full busy={busy} busyLabel="Sending the code" disabled={waiting > 0}>
          {waitOr(waiting, "E-mail me a code")}
        </Button>
        {askingAgain ? (
          <Button
            variant="secondary"
            full
            onClick={() => {
              setAskingAgain(false);
              setError(null);
              focusSoon("sign-in-code");
            }}
          >
            Enter the code you have
          </Button>
        ) : null}
      </form>
      {guest}
      <p className="label-text muted">
        You never need an account to buy. <Link href="/help/privacy">How we use your details</Link>
      </p>
    </div>
  );
}
