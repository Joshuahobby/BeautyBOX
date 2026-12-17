"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { VendorAuthFrame } from "@/components/vendor/VendorAuthFrame";
import { completeStaffPasswordReset, LINK_PROBLEM_TEXT, linkProblemFromCode, passwordProblem, readResetLink, STAFF_PASSWORD_MIN, type LinkProblem } from "@/lib/staff-password";
import { api } from "@/lib/api-client";
import { vendorAuthClient } from "@/lib/supabase-browser";
import styles from "@/components/vendor/Vendor.module.css";

// Seller password reset, step 2: the e-mailed link brings a one-time code that the browser client
// exchanges for a session while the page loads. Same checks as the staff page: only a code
// exchanged by THIS visit is used, and a seller with an authenticator must enter its code first.

type Stage =
  | { kind: "loading" }
  | { kind: "google" }
  | { kind: "linkProblem"; problem: LinkProblem }
  | { kind: "code"; factorId: string; email: string }
  | { kind: "choose"; email: string }
  | { kind: "error"; message: string };

const UNAVAILABLE = "Password reset is unavailable right now. Try again shortly.";
const UPDATE_UNAVAILABLE = "Password reset is unavailable right now. Try again shortly, or contact BeautyBOX support.";

async function passwordStage(email: string): Promise<Stage> {
  const { method } = await api<{ method: string }>("/vendor/mfa?purpose=password-reset");
  if (method === "GOOGLE") return { kind: "google" };
  if (method !== "PASSWORD") throw new Error("Unknown sign-in method");
  return { kind: "choose", email };
}

async function runSetup(href: string): Promise<Stage> {
  const link = readResetLink(href);
  if (link.problem) return { kind: "linkProblem", problem: link.problem };
  if (!link.hasCode) return { kind: "linkProblem", problem: "missing" };
  try {
    const auth = vendorAuthClient().auth;
    const { error: exchangeError } = await auth.initialize();
    if (exchangeError) {
      const code = (exchangeError as { code?: string; details?: { code?: string } }).details?.code ?? (exchangeError as { code?: string }).code;
      return { kind: "linkProblem", problem: linkProblemFromCode(code) };
    }
    if (new URL(window.location.href).searchParams.has("code")) return { kind: "linkProblem", problem: "otherBrowser" };
    const { data: user } = await auth.getUser();
    if (!user.user) return { kind: "linkProblem", problem: "invalid" };
    const email = user.user.email ?? "";
    const { data: factors, error: listError } = await auth.mfa.listFactors();
    if (listError) throw listError;
    const { data: aal, error: aalError } = await auth.mfa.getAuthenticatorAssuranceLevel();
    if (aalError) throw aalError;
    const verified = (factors?.totp as { id: string; status: string }[] | undefined)?.find((f) => f.status === "verified");
    if (verified && aal?.currentLevel !== "aal2") return { kind: "code", factorId: verified.id, email };
    return await passwordStage(email);
  } catch (error) {
    const detail = error as { code?: string; name?: string } | null;
    console.error("[vendor reset] setup failed:", detail?.code ?? detail?.name ?? "unknown");
    return { kind: "error", message: UNAVAILABLE };
  }
}

let setupInFlight: Promise<Stage> | null = null;
function setupOnce(href: string): Promise<Stage> {
  setupInFlight ??= runSetup(href).finally(() => {
    setupInFlight = null;
  });
  return setupInFlight;
}

export default function VendorResetPasswordPage() {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    // Read the link before the client is created: it consumes and removes the code.
    const href = window.location.href;
    void setupOnce(href).then((next) => {
      window.history.replaceState(window.history.state, "", window.location.pathname);
      if (active) setStage(next);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (stage.kind === "google") router.replace("/vendor/sign-in?error=use-google");
  }, [router, stage.kind]);

  async function verifyCode(event: React.FormEvent) {
    event.preventDefault();
    if (stage.kind !== "code") return;
    if (!/^\d{6}$/.test(code.trim())) {
      setError("Enter the 6-digit code from your authenticator app.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { error: verifyError } = await vendorAuthClient().auth.mfa.challengeAndVerify({ factorId: stage.factorId, code: code.trim() });
      if (verifyError) {
        setError("That code did not work. Check the time on your phone and try the newest code.");
        return;
      }
      setCode("");
      setStage(await passwordStage(stage.email));
    } catch {
      setError(UNAVAILABLE);
    } finally {
      setBusy(false);
    }
  }

  async function choosePassword(event: React.FormEvent) {
    event.preventDefault();
    if (stage.kind !== "choose") return;
    const problem = passwordProblem(password, repeat);
    if (problem) {
      setError(problem);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const checked = await passwordStage(stage.email);
      if (checked.kind !== "choose") return setStage(checked);
      const result = await completeStaffPasswordReset(vendorAuthClient().auth, password, { unavailableMessage: UPDATE_UNAVAILABLE });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setPassword("");
      setRepeat("");
      router.replace("/vendor/sign-in?reset=1");
      router.refresh();
    } catch {
      setError(UNAVAILABLE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <VendorAuthFrame title="Choose a new password">
      {stage.kind === "loading" ? <p role="status">Checking your reset link</p> : null}
      {stage.kind === "error" ? (
        <Notice tone="danger" role="alert" title={stage.message} actions={<Button variant="secondary" onClick={() => window.location.reload()}>Try again</Button>} />
      ) : null}
      {stage.kind === "linkProblem" ? (
        <Notice tone="warning" role="alert" title={LINK_PROBLEM_TEXT[stage.problem]} actions={<ButtonLink href="/vendor/forgot-password" variant="secondary">Request a new link</ButtonLink>}>
          <p>Reset links work once, for a short time, in the browser that requested them.</p>
        </Notice>
      ) : null}
      {stage.kind === "code" ? (
        <form onSubmit={verifyCode} className={styles.stack} noValidate>
          <p className={`label-text ${styles.lead}`}>Account: {stage.email}</p>
          <p>Your account uses two-step verification. Enter the 6-digit code from your authenticator app before choosing a new password.</p>
          <TextField
            id="vendor-reset-code"
            label="Verification code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            error={error}
          />
          <Button type="submit" full busy={busy} busyLabel="Verifying">
            Verify
          </Button>
        </form>
      ) : null}
      {stage.kind === "choose" ? (
        <form onSubmit={choosePassword} className={styles.stack} noValidate>
          <p className={`label-text ${styles.lead}`}>Account: {stage.email}</p>
          {error ? <Notice tone="danger" title={error} role="alert" /> : null}
          <TextField
            id="vendor-new-password"
            label="New password"
            type="password"
            autoComplete="new-password"
            minLength={STAFF_PASSWORD_MIN}
            help={`At least ${STAFF_PASSWORD_MIN} characters. A password manager's generated password is best.`}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <TextField id="vendor-repeat-password" label="Repeat new password" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
          <Button type="submit" full busy={busy} busyLabel="Saving">
            Save new password
          </Button>
        </form>
      ) : null}
      <p className="label-text">
        <Link href="/vendor/sign-in">Back to sign in</Link>
      </p>
    </VendorAuthFrame>
  );
}
