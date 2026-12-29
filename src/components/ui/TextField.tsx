"use client";

import { AlertCircle } from "lucide-react";
import { useId, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { useEarlyTyping } from "@/lib/use-early-typing";
import styles from "./Field.module.css";

type FieldProps = {
  label: string;
  help?: string;
  error?: string | null;
  optional?: boolean;
  optionalText?: string;
};

/** Persistent label, connected help and error text (UX-CONTRACT forms). */
export function TextField({
  label,
  help,
  error,
  optional,
  optionalText = "optional",
  id,
  "aria-describedby": describedBy,
  ...input
}: FieldProps & InputHTMLAttributes<HTMLInputElement>) {
  const field = useEarlyTyping<HTMLInputElement>(input.value, input.onChange);
  const generated = useId();
  const inputId = id ?? generated;
  const helpId = help ? `${inputId}-help` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  // Each once: some forms name the field's own error and help themselves.
  const describing = new Set([errorId, ...(describedBy?.split(" ") ?? []), helpId].filter(Boolean));
  return (
    <div className={styles.field}>
      <label htmlFor={inputId} className={styles.label}>
        {label} {optional ? <span className={styles.optional}>({optionalText})</span> : null}
      </label>
      <input
        ref={field}
        id={inputId}
        className={styles.input}
        aria-invalid={error ? true : undefined}
        aria-describedby={[...describing].join(" ") || undefined}
        required={!optional}
        {...input}
      />
      {error ? (
        <p id={errorId} className={styles.error}>
          <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />
          {error}
        </p>
      ) : null}
      {help ? (
        <p id={helpId} className={styles.help}>
          {help}
        </p>
      ) : null}
    </div>
  );
}

export function TextAreaField({
  label,
  help,
  error,
  optional,
  optionalText = "optional",
  id,
  ...input
}: FieldProps & TextareaHTMLAttributes<HTMLTextAreaElement>) {
  const field = useEarlyTyping<HTMLTextAreaElement>(input.value, input.onChange);
  const generated = useId();
  const inputId = id ?? generated;
  const helpId = help ? `${inputId}-help` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  return (
    <div className={styles.field}>
      <label htmlFor={inputId} className={styles.label}>
        {label} {optional ? <span className={styles.optional}>({optionalText})</span> : null}
      </label>
      <textarea
        ref={field}
        id={inputId}
        className={styles.input}
        aria-invalid={error ? true : undefined}
        aria-describedby={[errorId, helpId].filter(Boolean).join(" ") || undefined}
        {...input}
      />
      {error ? (
        <p id={errorId} className={styles.error}>
          <AlertCircle size={16} strokeWidth={2} aria-hidden="true" />
          {error}
        </p>
      ) : null}
      {help ? (
        <p id={helpId} className={styles.help}>
          {help}
        </p>
      ) : null}
    </div>
  );
}
