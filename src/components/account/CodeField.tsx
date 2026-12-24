"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { ApiError } from "@/lib/api-client";
import { waitText } from "@/lib/shopper-account";
import { keepWait, waitLeft, type CodeUse } from "@/lib/shopper-codes";
import { messages } from "@/messages";

/** The answer to every request for an e-mailed code. */
export type SentCode = { codeId: string; expiresAt: string; resendAfterSeconds: number; message: string };

/**
 * Moves the focus to a control that replaces the one just pressed. On a busy phone the new control can take
 * more than one frame to appear, or to become active again, so it waits up to half a second for it.
 */
export function focusSoon(id: string, frames = 30) {
  window.requestAnimationFrame(() => {
    const target = document.getElementById(id);
    target?.focus();
    if (frames > 1 && (!target || document.activeElement !== target)) focusSoon(id, frames - 1);
  });
}

/**
 * Above the field. The address is named only while the page knows it: it is never stored, so after a reload
 * the sentence does without it. The field's own help says where to look when the e-mail is not there.
 */
export const codeSent = (address: string | null, again: boolean) =>
  `Check ${address ? `the inbox of ${address}` : "your inbox"} for a ${again ? "new " : ""}6-digit code. It works for 10 minutes.`;

export const CODE_REQUIRED = "Enter the 6-digit code from the e-mail.";

/** What the server said, or a plain sentence when it said nothing. */
export const errorText = (error: unknown) => (error instanceof ApiError ? error.message : messages.errors.generic);

/**
 * One field for the 6-digit code, which a phone can fill in from the e-mail. Pasted spaces are dropped. The
 * sentence that says where the code went has the id `<id>-sent`, so that it is read with the field.
 */
export function CodeField({
  id,
  value,
  onChange,
  error,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
}) {
  return (
    <TextField
      id={id}
      label="6-digit code"
      inputMode="numeric"
      autoComplete="one-time-code"
      value={value}
      onChange={(event) => onChange(event.target.value.replace(/\D/g, "").slice(0, 6))}
      aria-describedby={`${id}-sent`}
      help="Can't find it? Check Spam or Promotions."
      error={error}
    />
  );
}

/** Seconds left before another code may be asked for. The end survives a reload. */
export function useWait(use: CodeUse): [number, (seconds: number) => void] {
  const [left, setLeft] = useState(0);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => {
      if (active) setLeft(waitLeft(use));
    });
    return () => {
      active = false;
    };
  }, [use]);
  const ending = useRef(0);
  useEffect(() => {
    if (left === 0) return;
    // Counted from the end, not in steps: a phone that slept shows the right time when it wakes.
    if (ending.current <= Date.now()) ending.current = Date.now() + left * 1000;
    const timer = window.setTimeout(() => setLeft(Math.max(0, Math.ceil((ending.current - Date.now()) / 1000))), 1000);
    return () => window.clearTimeout(timer);
  }, [left]);
  return [
    left,
    (seconds) => {
      ending.current = Date.now() + seconds * 1000;
      keepWait(use, seconds);
      setLeft(seconds);
    },
  ];
}

/** On a button that has to wait: how long, instead of a grey button without a reason. */
export const waitOr = (wait: number, words: string) => <span className="tabular">{wait > 0 ? `Try again in ${waitText(wait)}` : words}</span>;

/** Inactive until the wait ends, because asking too early still counts towards the limit. */
export function ResendButton({ wait, busy, onClick }: { wait: number; busy?: boolean; onClick: () => void }) {
  return (
    <Button variant="secondary" full disabled={wait > 0} busy={busy} busyLabel="Sending the code" onClick={onClick}>
      <span className="tabular">{wait > 0 ? `New code in ${waitText(wait)}` : "Send another code"}</span>
    </Button>
  );
}
