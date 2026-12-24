"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import { ApiError } from "@/lib/api-client";
import { waitText } from "@/lib/shopper-account";
import { messages } from "@/messages";

/** The answer to every request for an e-mailed code. */
export type SentCode = { codeId: string; expiresAt: string; resendAfterSeconds: number; message: string };

/** Moves the focus after the next paint, for a control that replaces the one just pressed. */
export const focusSoon = (id: string) => window.requestAnimationFrame(() => document.getElementById(id)?.focus());

/** Above the field. The field's own help says where to look when the e-mail is not there. */
export const CODE_SENT = "Check your inbox for a 6-digit code. It works for 10 minutes.";
export const CODE_SENT_AGAIN = "Check your inbox for a new 6-digit code. It works for 10 minutes.";

export const CODE_REQUIRED = "Enter the 6-digit code from the e-mail.";

/** What the server said, or a plain sentence when it said nothing. */
export const errorText = (error: unknown) => (error instanceof ApiError ? error.message : messages.errors.generic);

/** One field for the 6-digit code, which a phone can fill in from the e-mail. Pasted spaces are dropped. */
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
      help="Can't find it? Check Spam or Promotions."
      error={error}
    />
  );
}

/** Seconds left before another code may be asked for. */
export function useWait(): [number, (seconds: number) => void] {
  const [until, setUntil] = useState(0);
  const [now, setNow] = useState(0);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (left === 0) return;
    const timer = window.setTimeout(() => setNow(Date.now()), 1000);
    return () => window.clearTimeout(timer);
  }, [left, now]);
  return [
    left,
    (seconds) => {
      const start = Date.now();
      setNow(start);
      setUntil(start + seconds * 1000);
    },
  ];
}

/** Inactive until the wait ends, because asking too early still counts towards the limit. */
export function ResendButton({ wait, busy, onClick }: { wait: number; busy?: boolean; onClick: () => void }) {
  return (
    <Button variant="secondary" full disabled={wait > 0} busy={busy} busyLabel="Sending the code" onClick={onClick}>
      <span className="tabular">{wait > 0 ? `Send another code in ${waitText(wait)}` : "Send another code"}</span>
    </Button>
  );
}
