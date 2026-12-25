"use client";

import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { stopOrderAlerts } from "@/components/pwa/OrderAlerts";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection } from "@/lib/api-client";
import { codeProblem, forgetCode, keepCode, savedCode } from "@/lib/shopper-codes";
import { AccountError, ContactShop } from "./AccountError";
import { forgetShopper, useAccount } from "./AccountProvider";
import { CODE_REQUIRED, CodeField, codeSent, focusSoon, ResendButton, useWait, waitOr, type SentCode } from "./CodeField";
import { Outcome } from "./Outcome";
import { sessionOver } from "./session-over";
import styles from "./Account.module.css";

const CONFIRM = "DELETE";
const CONFIRM_REQUIRED = "Type DELETE in capital letters to confirm.";

/** Deletes the account after a code sent to its own address, and the word typed out (DR-201). */
export function DeleteAccountDialog({ email }: { email: string }) {
  const { hideToLeave } = useAccount();
  const [open, setOpen] = useState(false);
  const [codeId, setCodeId] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState("");
  const [confirmError, setConfirmError] = useState<string | null>(null);
  // Said right above the button that was pressed: the dialog is longer than a phone's screen.
  const [failure, setFailure] = useState<{ of: "send" | "delete"; error: unknown } | null>(null);
  const [busy, setBusy] = useState<"send" | "delete" | null>(null);
  const [wait, startWait] = useWait("deletion");
  // An earlier try got no clear answer, so "signed out" now means that it did work.
  const unanswered = useRef(false);
  const here = useRef(false);

  // A reload while the code is on its way, for example after reading the e-mail: go on where they were.
  useEffect(() => {
    let active = true;
    here.current = true;
    void Promise.resolve().then(() => {
      const saved = active ? savedCode("deletion") : null;
      if (!saved) return;
      if (saved.expired) return forgetCode("deletion");
      setCodeId(saved.codeId);
      setOpen(true);
    });
    return () => {
      active = false;
      here.current = false;
      // Gone to another page of the shop: the dialog does not open by itself on a later visit.
      if (window.location.pathname !== "/account") forgetCode("deletion");
    };
  }, []);

  async function send() {
    setBusy("send");
    setFailure(null);
    setCodeError(null);
    try {
      const sent = await api<SentCode>("/account/deletion-code", { method: "POST" });
      if (!here.current) return; // They went on to another page before the answer came.
      keepCode("deletion", sent.codeId);
      setCodeId(sent.codeId);
      setAgain(codeId !== null);
      setCode("");
      startWait(sent.resendAfterSeconds);
      focusSoon("delete-code");
    } catch (e) {
      if (e instanceof ApiError && e.retryAfterSeconds) startWait(e.retryAfterSeconds);
      setFailure({ of: "send", error: e });
    } finally {
      setBusy(null);
    }
  }

  async function gone() {
    // An open dialog would keep the focus and the screen reader to itself.
    setOpen(false);
    hideToLeave();
    await stopOrderAlerts();
    forgetShopper("deleted");
    window.location.replace("/");
  }

  async function remove(event: React.FormEvent) {
    event.preventDefault();
    const typed = confirm.trim();
    const codeMissing = code.length !== 6;
    setCodeError(codeMissing ? CODE_REQUIRED : null);
    setConfirmError(typed === CONFIRM ? null : CONFIRM_REQUIRED);
    if (codeMissing || typed !== CONFIRM) return focusSoon(codeMissing ? "delete-code" : "delete-confirm");
    setBusy("delete");
    setFailure(null);
    try {
      await api("/account/deletion", { method: "POST", body: { codeId, code, confirm: typed } });
      await gone();
    } catch (e) {
      if (unanswered.current && sessionOver(e)) return void gone();
      if (!isDefiniteRejection(e)) unanswered.current = true;
      const wrong = codeProblem("deletion", e);
      if (wrong) {
        setCodeError(wrong);
        focusSoon("delete-code");
      } else if (e instanceof ApiError && e.fieldErrors.some((f) => f.field === "confirm")) {
        setConfirmError(CONFIRM_REQUIRED);
        focusSoon("delete-confirm");
      } else setFailure({ of: "delete", error: e });
      setBusy(null);
    }
  }

  const failed = (of: "send" | "delete") => {
    if (failure?.of !== of) return null;
    const { error } = failure;
    return (
      <Outcome>
        <AccountError error={error} next="/account">
          {error instanceof ApiError && error.code === "ACTION_NOT_ALLOWED" ? (
            <ContactShop about={`Hello BeautyBOX, I want to delete my account. The answer was: ${error.message}`} />
          ) : null}
        </AccountError>
      </Outcome>
    );
  };
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (!next) {
          setFailure(null);
          setCode("");
          setCodeError(null);
          setConfirm("");
          setConfirmError(null);
          // Closed on purpose: a reload does not open it again. The code itself still works on this page.
          forgetCode("deletion");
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
              Your orders stay with BeautyBOX, because tax law requires us to keep sales records. You will not be able to open them here
              any more. Write down the order numbers if you may need help later.
            </p>
            <p>If you also sell on BeautyBOX, your shop stays open.</p>
          </div>
          {codeId ? (
            <form className={styles.form} onSubmit={remove} noValidate>
              <p id="delete-code-sent" role="status">
                {codeSent(email, again)}
              </p>
              <CodeField
                id="delete-code"
                value={code}
                onChange={(value) => {
                  setCode(value);
                  setCodeError(null);
                }}
                error={codeError}
              />
              <TextField
                id="delete-confirm"
                label="Type DELETE to confirm"
                autoComplete="off"
                autoCapitalize="characters"
                spellCheck={false}
                maxLength={20}
                value={confirm}
                onChange={(event) => {
                  setConfirm(event.target.value);
                  setConfirmError(null);
                }}
                error={confirmError}
              />
              {failed("delete")}
              <Button type="submit" full busy={busy === "delete"} disabled={busy !== null} busyLabel="Deleting your account">
                Delete my account for good
              </Button>
              {failed("send")}
              <ResendButton wait={wait} busy={busy === "send"} onClick={() => void send()} />
            </form>
          ) : (
            <>
              {failed("send")}
              <Button full busy={busy === "send"} disabled={wait > 0} busyLabel="Sending the code" onClick={() => void send()}>
                {waitOr(wait, "E-mail me a code to confirm")}
              </Button>
            </>
          )}
          <Dialog.Close asChild>
            <Button variant="secondary" disabled={busy !== null}>
              Keep my account
            </Button>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
