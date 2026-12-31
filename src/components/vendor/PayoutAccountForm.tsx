"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, newIdempotencyKey } from "@/lib/api-client";
import { asPayout, payoutAccountProblem, type PayoutAccountFields, type PayoutAccountProblem } from "@/lib/payout-account-form";
import type { PayoutMethod } from "@/lib/vendor-onboarding-form";
import type { VendorPayoutAccount } from "@/modules/payouts/destination";
import { PAYOUT_METHOD_LABEL } from "./labels";
import { MONEY_COPY, PAYOUT_ACCOUNT_COPY as copy, payoutAccountWait } from "./money-labels";
import { kigaliDateTime } from "./order-labels";
import { PayoutAccountPill } from "./OrderStatePill";
import styles from "./Vendor.module.css";

// The owner of an approved or closed shop changes the payout account (DR-222). Two steps on one screen: the new
// account, then the 6-digit code e-mailed for exactly that account. Payouts then wait 24 hours and for BeautyBOX
// Finance to check it. Nothing here decides anything: the server checks every rule again.

const METHODS = Object.keys(PAYOUT_METHOD_LABEL) as PayoutMethod[];

export function PayoutAccountForm({ sellerId, email, state }: { sellerId: string; email: string | null; state: VendorPayoutAccount }) {
  const router = useRouter();
  // What the server last read is what is shown. The answer to a save stands in only until the page has read again,
  // so a later change on the server (BeautyBOX checking the account) is not hidden behind an old answer.
  const [answer, setAnswer] = useState<{ after: VendorPayoutAccount; next: VendorPayoutAccount } | null>(null);
  const account = answer?.after === state ? answer.next : state;
  const [fields, setFields] = useState<PayoutAccountFields>({
    method: (account.account?.method as PayoutMethod | undefined) ?? "MTN_MOMO_RWA", destination: "", holder: account.account?.accountHolderName ?? "",
  });
  const [stage, setStage] = useState<"edit" | "code">("edit");
  const [challenge, setChallenge] = useState<{ challengeId: string; expiresAt: number; version: number } | null>(null);
  const [otp, setOtp] = useState("");
  const [busy, setBusy] = useState<"code" | "confirm" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<PayoutAccountProblem | null>(null);
  const [saved, setSaved] = useState<"changed" | "same" | null>(null);
  // One key per intent, so a retry after a dropped connection cannot change the account twice.
  const retry = useRef<{ intent: string; key: string } | null>(null);
  const bank = fields.method === "BANK_TRANSFER";
  const set = <K extends keyof PayoutAccountFields>(field: K, value: PayoutAccountFields[K]) => {
    setFields((all) => ({ ...all, [field]: value }));
    setFieldError(null);
  };

  async function askForCode(event?: React.FormEvent) {
    event?.preventDefault();
    const found = payoutAccountProblem(fields);
    setError(null);
    setCodeError(null);
    setSaved(null);
    if (found) {
      setFieldError(found);
      document.getElementById(`payout-${found.field}`)?.focus();
      return;
    }
    setBusy("code");
    try {
      const sent = await api<{ challengeId: string; expiresAt: string }>("/vendor/step-up", {
        method: "POST",
        body: { action: "VENDOR_PAYOUT_DESTINATION", expectedSellerId: sellerId, expectedVersion: account.version, payout: asPayout(fields) },
      });
      setChallenge({ challengeId: sent.challengeId, expiresAt: Date.parse(sent.expiresAt), version: account.version });
      setOtp("");
      setStage("code");
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setBusy(null);
    }
  }

  async function confirm(event: React.FormEvent) {
    event.preventDefault();
    if (!challenge) return;
    if (Date.now() >= challenge.expiresAt) {
      setChallenge(null);
      setError(copy.expired);
      return;
    }
    if (!/^\d{6}$/.test(otp)) {
      setCodeError(copy.codeDigits);
      return;
    }
    setBusy("confirm");
    setError(null);
    setCodeError(null);
    const body = { expectedSellerId: sellerId, expectedVersion: challenge.version, payout: asPayout(fields), stepUp: { challengeId: challenge.challengeId, code: otp } };
    const intent = JSON.stringify(body);
    if (retry.current?.intent !== intent) retry.current = { intent, key: newIdempotencyKey() };
    try {
      const next = await api<VendorPayoutAccount>("/vendor/payout-account", { method: "POST", idempotencyKey: retry.current.key, body });
      retry.current = null;
      setSaved(next.version === challenge.version ? "same" : "changed");
      setAnswer({ after: state, next });
      setChallenge(null);
      setStage("edit");
      // The account number is not kept on the screen once it is saved.
      setFields((all) => ({ ...all, destination: "" }));
      router.refresh();
    } catch (cause) {
      // A wrong or used-up code is fixed next to the field; anything else is shown above it.
      if (cause instanceof ApiError && cause.status === 401) setCodeError(cause.message);
      else setError(cause instanceof ApiError ? cause.message : copy.failed);
    } finally {
      setOtp("");
      setBusy(null);
    }
  }

  const current = account.account;
  const wait = current ? payoutAccountWait(current, account.payoutsWaitUntil ? kigaliDateTime(account.payoutsWaitUntil) : null) : null;
  return (
    <div className={styles.stack}>
      <p className={styles.lead}>{copy.lead}</p>

      <section className={styles.fieldset} aria-labelledby="payout-now">
        <h2 id="payout-now" className="section-title">{copy.current}</h2>
        {current ? (
          <>
            <PayoutAccountPill verified={current.verifiedAt !== null} />
            {wait ? <p className={`label-text ${styles.lead}`}>{wait}</p> : null}
            <dl className={styles.facts}>
              <div><dt>{MONEY_COPY.accountMethod}</dt><dd>{PAYOUT_METHOD_LABEL[current.method] ?? copy.title}</dd></div>
              <div><dt>{MONEY_COPY.accountNumber}</dt><dd className="tabular">{current.destinationMasked}</dd></div>
              <div><dt>{MONEY_COPY.accountHolder}</dt><dd>{current.accountHolderName}</dd></div>
            </dl>
          </>
        ) : (
          <p>{copy.none}</p>
        )}
      </section>

      {saved ? (
        <Notice tone={saved === "changed" ? "success" : "info"} title={saved === "changed" ? copy.savedTitle : copy.sameTitle} role="status">
          <p>{saved === "changed" ? copy.savedBody : copy.sameBody}</p>
        </Notice>
      ) : null}
      {error ? <Notice tone="danger" title={error} role="alert" /> : null}

      {stage === "edit" ? (
        <form className={styles.stack} onSubmit={askForCode} noValidate aria-label={copy.newAccount}>
          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>{copy.newAccount}</legend>
            <div className={styles.field}>
              <label htmlFor="payout-method" className="label-text u-w-500">{copy.method}</label>
              <select id="payout-method" className={styles.select} value={fields.method} onChange={(event) => set("method", event.target.value as PayoutMethod)}>
                {METHODS.map((value) => <option key={value} value={value}>{PAYOUT_METHOD_LABEL[value]}</option>)}
              </select>
            </div>
            <TextField
              id="payout-destination" label={bank ? copy.bankNumber : copy.mobileNumber} inputMode={bank ? "text" : "tel"} autoComplete="off"
              value={fields.destination} onChange={(event) => set("destination", event.target.value)}
              error={fieldError?.field === "destination" ? fieldError.message : undefined}
              help={bank ? copy.bankHelp : copy.mobileHelp}
            />
            <TextField
              id="payout-holder" label={copy.holder} autoComplete="name"
              value={fields.holder} onChange={(event) => set("holder", event.target.value)}
              error={fieldError?.field === "holder" ? fieldError.message : undefined}
              help={copy.holderHelp}
            />
          </fieldset>
          <div className={styles.actions}>
            <Button type="submit" busy={busy === "code"} busyLabel={copy.sending}>{copy.send}</Button>
          </div>
        </form>
      ) : (
        <form className={styles.stack} onSubmit={confirm} noValidate aria-label="Confirm with your code">
          <p>{copy.codeSent(email)}</p>
          <dl className={styles.facts}>
            <div><dt>{MONEY_COPY.accountMethod}</dt><dd>{PAYOUT_METHOD_LABEL[fields.method]}</dd></div>
            <div><dt>{MONEY_COPY.accountNumber}</dt><dd className="tabular">{fields.destination.trim()}</dd></div>
            <div><dt>{MONEY_COPY.accountHolder}</dt><dd>{fields.holder.trim()}</dd></div>
          </dl>
          <TextField
            id="payout-code" label={copy.code} inputMode="numeric" autoComplete="one-time-code" maxLength={6}
            value={otp} disabled={busy !== null || !challenge} error={codeError ?? undefined}
            onChange={(event) => setOtp(event.target.value.replace(/\D/g, ""))}
          />
          <div className={styles.actions}>
            <Button type="submit" busy={busy === "confirm"} busyLabel={copy.confirming} disabled={!challenge}>{copy.confirm}</Button>
            <Button variant="secondary" onClick={() => void askForCode()} busy={busy === "code"} busyLabel={copy.sending} disabled={busy === "confirm"}>
              {copy.resend}
            </Button>
            <Button variant="quiet" onClick={() => { setStage("edit"); setChallenge(null); setOtp(""); setCodeError(null); }} disabled={busy !== null}>
              {copy.edit}
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}
