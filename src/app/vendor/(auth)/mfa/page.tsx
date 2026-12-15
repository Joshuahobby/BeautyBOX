"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { VendorAuthFrame } from "@/components/vendor/VendorAuthFrame";
import { api, ApiError } from "@/lib/api-client";
import { vendorAuthClient } from "@/lib/supabase-browser";
import { decideFromServerStatus, decideFromSession, type MfaServerStatus } from "@/lib/vendor-mfa-flow";
import styles from "@/components/vendor/Vendor.module.css";

type Stage =
  | { kind: "loading" }
  | { kind: "signedOut" }
  | { kind: "noAccess" }
  | { kind: "signInAgain" }
  | { kind: "enroll"; factorId: string; qr: string; secret: string }
  | { kind: "verify"; factorId: string }
  | { kind: "error"; message: string };

type Setup = Stage | { kind: "alreadyVerified" };

const UNAVAILABLE = "Two-step verification is unavailable right now. Try again shortly.";

type MfaStatus = MfaServerStatus;

/** What the server already knows about this session. A session that carries both factors is done. */
async function serverStatus(): Promise<MfaStatus | Stage> {
  try {
    return await api<MfaStatus>("/vendor/mfa");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return { kind: "signedOut" };
    if (error instanceof ApiError && error.status === 403 && error.message.includes("vendor access")) return { kind: "noAccess" };
    // A recovering seller is refused until both factors are proven again; carry on to the factor check.
    return { mfaState: "UNKNOWN", sessionVerified: false };
  }
}

async function runSetup(): Promise<Setup> {
  try {
    const status = await serverStatus();
    if ("kind" in status) return status;
    const fromServer = decideFromServerStatus(status);
    if (fromServer === "done") return { kind: "alreadyVerified" };
    if (fromServer === "promote") {
      // Both factors are already on this session: record that before moving on, or /vendor refuses
      // the seller again and sends them straight back here.
      try {
        await api<MfaStatus>("/vendor/mfa", { method: "POST" });
        return { kind: "alreadyVerified" };
      } catch (cause) {
        if (cause instanceof ApiError && cause.status === 401) return { kind: "signedOut" };
        if (cause instanceof ApiError && cause.status === 403) return { kind: "signInAgain" };
        throw cause;
      }
    }
    const auth = vendorAuthClient().auth;
    const { data: user } = await auth.getUser();
    if (!user.user) return { kind: "signedOut" };
    const { data: aal } = await auth.mfa.getAuthenticatorAssuranceLevel();
    const { data: factors, error: listError } = await auth.mfa.listFactors();
    if (listError) throw listError;
    const verified = (factors?.totp as { id: string; status: string }[] | undefined)?.find((f) => f.status === "verified");
    const fromSession = decideFromSession({ level: aal?.currentLevel, hasVerifiedFactor: Boolean(verified) });
    // The server did not accept this session, so sending it on to /vendor would only loop.
    if (fromSession === "signInAgain") return { kind: "signInAgain" };
    if (fromSession === "verify" && verified) return { kind: "verify", factorId: verified.id };
    // Remove abandoned, never-verified enrolments before starting a new one.
    for (const f of (factors?.all ?? []) as { id: string; status: string }[]) {
      if (f.status === "verified") continue;
      const { error: unenrollError } = await auth.mfa.unenroll({ factorId: f.id });
      if (unenrollError && unenrollError.code !== "mfa_factor_not_found") throw unenrollError;
    }
    // Supabase needs a unique name per factor, so each enrolment gets its own.
    const friendlyName = `BeautyBOX seller ${new Date().toISOString().slice(0, 10)} ${crypto.randomUUID().slice(0, 8)}`;
    const { data, error: enrollError } = await auth.mfa.enroll({ factorType: "totp", friendlyName });
    if (enrollError || !data) throw enrollError ?? new Error("enroll failed");
    return { kind: "enroll", factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret };
  } catch (error) {
    // Error codes only (never tokens or secrets), so a failure can be diagnosed from the console.
    const detail = error as { code?: string; name?: string } | null;
    console.error("[vendor mfa] setup failed:", detail?.code ?? detail?.name ?? "unknown");
    return { kind: "error", message: UNAVAILABLE };
  }
}

// One setup at a time per page load: React runs effects twice in development, and two
// concurrent enrolments collide on the provider's unique factor name.
let setupInFlight: Promise<Setup> | null = null;
function setupOnce(): Promise<Setup> {
  setupInFlight ??= runSetup().finally(() => {
    setupInFlight = null;
  });
  return setupInFlight;
}

// Two-step verification (authenticator app) for sellers. Once the session carries the password
// and the authenticator code, the server is told so the shop's protection moves to "required".
export default function VendorMfaPage() {
  const router = useRouter();
  const [stage, setStage] = useState<Stage>({ kind: "loading" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  async function signOutAndRestart() {
    setLeaving(true);
    try {
      await vendorAuthClient().auth.signOut();
    } catch {
      // Nothing to end if the session is already gone; the sign-in page is still the right place.
    } finally {
      router.replace("/vendor/sign-in");
      router.refresh();
    }
  }

  useEffect(() => {
    let active = true;
    void setupOnce().then((result) => {
      if (!active) return;
      if (result.kind === "alreadyVerified") {
        router.replace("/vendor");
        router.refresh();
        return;
      }
      setStage(result);
    });
    return () => {
      active = false;
    };
  }, [router]);

  async function verify(event: React.FormEvent) {
    event.preventDefault();
    if (stage.kind !== "enroll" && stage.kind !== "verify") return;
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
      // Tell the server this session now carries both factors (it reads them from the session itself).
      await api<MfaStatus>("/vendor/mfa", { method: "POST" });
      router.replace("/vendor");
      router.refresh();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : UNAVAILABLE);
    } finally {
      setBusy(false);
    }
  }

  return (
    <VendorAuthFrame title="Two-step verification">
      {stage.kind === "loading" ? <p role="status">Loading</p> : null}
      {stage.kind === "error" ? (
        <Notice tone="danger" role="alert" title={stage.message} actions={<Button variant="secondary" onClick={() => window.location.reload()}>Try again</Button>} />
      ) : null}
      {stage.kind === "signedOut" ? (
        <Notice title="Sign in first." actions={<Button variant="secondary" onClick={() => router.replace("/vendor/sign-in")}>Go to sign in</Button>} />
      ) : null}
      {stage.kind === "signInAgain" ? (
        <Notice
          tone="warning"
          role="alert"
          title="Sign in again to finish two-step verification"
          actions={
            <Button variant="secondary" busy={leaving} busyLabel="Signing out" onClick={() => void signOutAndRestart()}>
              Sign out and sign in again
            </Button>
          }
        >
          <p>This sign-in can no longer be used, for example after your two-step verification was reset. Sign in again with your password, then your authenticator code.</p>
        </Notice>
      ) : null}
      {stage.kind === "noAccess" ? <Notice tone="warning" title="This account does not have seller access." /> : null}
      {stage.kind === "enroll" ? (
        <div className={styles.stack}>
          <p>Scan this code with an authenticator app (for example Google Authenticator or Microsoft Authenticator), then enter the 6-digit code it shows.</p>
          <img src={stage.qr} alt="QR code for your authenticator app" width={200} height={200} />
          <p className="label-text">
            Cannot scan? Enter this key manually: <code>{stage.secret}</code>
          </p>
        </div>
      ) : null}
      {stage.kind === "enroll" || stage.kind === "verify" ? (
        <form onSubmit={verify} className={styles.stack} noValidate>
          {stage.kind === "verify" ? <p>Enter the 6-digit code from your authenticator app.</p> : null}
          <TextField
            id="vendor-mfa-code"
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
          <p className={`label-text ${styles.lead}`}>Lost your authenticator app? Contact BeautyBOX support and we will reset your two-step verification.</p>
        </form>
      ) : null}
    </VendorAuthFrame>
  );
}
