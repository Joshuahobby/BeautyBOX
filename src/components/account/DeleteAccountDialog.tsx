"use client";

import { Dialog } from "radix-ui";
import { useRef, useState } from "react";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Button } from "@/components/ui/Button";
import { api, ApiError } from "@/lib/api-client";
import { AccountError, ContactShop, sessionOver } from "./AccountError";
import { forgetShopper } from "./AccountProvider";
import { CODE_REQUIRED, CODE_SENT, CODE_SENT_AGAIN, CodeField, ResendButton, useWait, type SentCode } from "./CodeField";
import styles from "./Account.module.css";

/** Deletes the account after a code sent to its own address (DR-201). */
export function DeleteAccountDialog() {
  const [open, setOpen] = useState(false);
  const [codeId, setCodeId] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState<"send" | "delete" | null>(null);
  const [wait, startWait] = useWait();
  // An earlier try got no clear answer, so "signed out" now means that it did work.
  const unanswered = useRef(false);

  async function send() {
    setBusy("send");
    setError(null);
    setCodeError(null);
    try {
      const sent = await api<SentCode>("/account/deletion-code", { method: "POST" });
      setCodeId(sent.codeId);
      setAgain(codeId !== null);
      setCode("");
      startWait(sent.resendAfterSeconds);
      window.requestAnimationFrame(() => document.getElementById("delete-code")?.focus());
    } catch (e) {
      if (e instanceof ApiError && e.retryAfterSeconds) startWait(e.retryAfterSeconds);
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  function gone() {
    forgetShopper("deleted");
    window.location.replace("/");
  }

  async function remove(event: React.FormEvent) {
    event.preventDefault();
    if (code.length !== 6) {
      setCodeError(CODE_REQUIRED);
      document.getElementById("delete-code")?.focus();
      return;
    }
    setBusy("delete");
    setError(null);
    setCodeError(null);
    try {
      await api("/account/deletion", { method: "POST", body: { codeId, code, confirm: "DELETE" } });
      await stopOrderAlerts();
      gone();
    } catch (e) {
      if (unanswered.current && sessionOver(e)) return gone();
      if (!(e instanceof ApiError) || e.status === 0 || e.status >= 500) unanswered.current = true;
      if (e instanceof ApiError && e.reason === "PROOF_REJECTED") setCodeError(e.message);
      else setError(e);
      setBusy(null);
    }
  }

  const refused = error instanceof ApiError && error.code === "ACTION_NOT_ALLOWED";
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (!next) {
          setError(null);
          setCode("");
          setCodeError(null);
        }
      }}
    >
      <Dialog.Trigger asChild>
        <Button variant="secondary">Delete my account</Button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.dialogOverlay} />
        <Dialog.Content aria-modal="true" className={styles.dialog} aria-describedby="delete-account-body">
          <Dialog.Title className="section-title">Delete your account?</Dialog.Title>
          <div id="delete-account-body" className="stack-3">
            <p>
              Your e-mail address, name, saved addresses and favourites are deleted, and you are signed out everywhere. This cannot be
              undone.
            </p>
            <p>
              Your orders stay with BeautyBOX, because tax law requires us to keep sales records. They no longer open from an account.
            </p>
          </div>
          {codeId ? (
            <form className={styles.form} onSubmit={remove} noValidate>
              <p role="status">{again ? CODE_SENT_AGAIN : CODE_SENT}</p>
              <CodeField
                id="delete-code"
                value={code}
                onChange={(value) => {
                  setCode(value);
                  setCodeError(null);
                }}
                error={codeError}
              />
              <Button type="submit" full busy={busy === "delete"} disabled={busy !== null} busyLabel="Deleting your account">
                Delete my account for good
              </Button>
              <ResendButton wait={wait} busy={busy === "send"} onClick={() => void send()} />
            </form>
          ) : (
            <Button full busy={busy === "send"} disabled={wait > 0} busyLabel="Sending the code" onClick={() => void send()}>
              E-mail me a code to confirm
            </Button>
          )}
          <AccountError error={error} next="/account">
            {refused ? <ContactShop about={`Hello BeautyBOX, I want to delete my account. The answer was: ${error.message}`} /> : null}
          </AccountError>
          <Dialog.Close asChild>
            <Button variant="quiet" disabled={busy !== null}>
              Keep my account
            </Button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
