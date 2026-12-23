"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AlertDialog, Dialog } from "radix-ui";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import {
  api,
  ApiError,
  isDefiniteRejection,
  newIdempotencyKey,
} from "@/lib/api-client";
import { announceStaff } from "./StaffAnnouncer";
import styles from "./Staff.module.css";

export type ActionField = {
  name: string;
  label: string;
  /** "checks" is a list of tick boxes from `options`; its value is sent as an array. */
  kind?: "text" | "textarea" | "amount" | "datetime" | "select" | "checks";
  defaultValue?: string;
  help?: string;
  options?: { value: string; label: string }[];
  optional?: boolean;
  /** Send a select's "true"/"false" value as a boolean. */
  asBoolean?: boolean;
  /** The smallest amount accepted (kind "amount"): 1 unless set. */
  min?: number;
};

type Operation = {
  id: string;
  state: "PENDING" | "SUCCEEDED" | "FAILED";
  statusUrl: string;
  outcome?: string | null;
};

export type ActionDialogProps = {
  triggerLabel: string;
  triggerVariant?: "primary" | "secondary" | "quiet" | "accent";
  triggerAriaLabel?: string;
  triggerClassName?: string;
  title: string;
  summary: string[];
  warning?: string;
  endpoint: string;
  staticBody?: Record<string, unknown>;
  fields: ActionField[];
  confirmLabel: string;
  /** Announced after success (defaults to "<title>: done."). */
  successMessage?: string;
  method?: "POST" | "PATCH";
  /** The endpoint answers with a pollable Operation (202). */
  operation?: boolean;
  /**
   * Opens as an alert dialog, for a step that cannot be undone: it names the record and the money,
   * and closes only by a button or the Escape key, never by a stray click outside.
   */
  alert?: boolean;
  // The four below are functions, so only a client component can pass them.
  /** Sends the request in place of `api` (for example to keep an extra field of the error answer). */
  request?: typeof api;
  /** The text shown for a refused request; the server's message unless set. */
  describeError?: (error: ApiError) => string;
  /** Checks the entries together once each field is valid; returns messages by field name. */
  checkBody?: (body: Record<string, unknown>) => Record<string, string>;
  /** Adds a confirm step: these lines, built from the entries, are shown before anything is sent. */
  review?: (body: Record<string, unknown>) => string[];
};

// The same parts under both Radix frames, so the dialog body is written once.
const FRAME = {
  dialog: { Root: Dialog.Root, Trigger: Dialog.Trigger, Portal: Dialog.Portal, Overlay: Dialog.Overlay, Content: Dialog.Content, Title: Dialog.Title, Close: Dialog.Close },
  alert: {
    Root: AlertDialog.Root,
    Trigger: AlertDialog.Trigger,
    Portal: AlertDialog.Portal,
    Overlay: AlertDialog.Overlay,
    Content: AlertDialog.Content,
    Title: AlertDialog.Title,
    Close: AlertDialog.Cancel,
  },
} as const;

function localNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function initialValues(fields: ActionField[]): Record<string, string> {
  return Object.fromEntries(
    fields.map((f) => [
      f.name,
      f.defaultValue ??
        (f.kind === "datetime"
          ? localNow()
          : f.kind === "select"
            ? (f.options?.[0]?.value ?? "")
            : ""),
    ]),
  );
}

/**
 * Staff action confirmation (A02/A03 guarded commands): names the record and the
 * consequence, requires a reason, keeps one idempotency key across a network retry,
 * and on a version conflict asks the user to reload instead of forcing the change.
 */
export function ActionDialog(props: ActionDialogProps) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [operation, setOperation] = useState<Operation | null>(null);
  // The confirm step (props.review): the entries as they will be sent, and what the user is asked.
  const [reviewing, setReviewing] = useState<{ lines: string[]; body: Record<string, unknown> } | null>(null);
  const intent = useRef<{
    key: string;
    endpoint: string;
    method: "POST" | "PATCH";
    body: Record<string, unknown>;
  } | null>(null);
  // True while the last attempt's outcome is unknown (network error, gateway page): the
  // same idempotency key must be reused, even across closing and reopening (RF-27).
  const [uncertain, setUncertain] = useState(false);
  // Incremented to stop any polling loop (dialog closed, reset, unmounted).
  const pollRun = useRef(0);

  useEffect(
    () => () => {
      pollRun.current++;
    },
    [],
  );

  function reset() {
    setErrors({});
    setError(null);
    setConflict(false);
    setOperation(null);
    setReviewing(null);
    pollRun.current++;
    if (!uncertain) intent.current = null;
  }

  function succeeded(message?: string) {
    announceStaff(message ?? props.successMessage ?? `${props.title}: done.`);
    // The trigger may disappear after the refresh; keep keyboard focus on the page.
    window.setTimeout(() => document.getElementById("main")?.focus(), 50);
  }

  function body(): Record<string, unknown> | null {
    const out: Record<string, unknown> = { ...(props.staticBody ?? {}) };
    const fieldErrors: Record<string, string> = {};
    for (const f of props.fields) {
      const raw = (values[f.name] ?? "").trim();
      if (!raw) {
        if (!f.optional) fieldErrors[f.name] = "Required.";
        else if (f.kind !== "amount") out[f.name] = "";
        continue;
      }
      if (f.kind === "amount") {
        if (
          !/^\d+$/.test(raw) ||
          !Number.isSafeInteger(Number(raw)) ||
          Number(raw) < (f.min ?? 1)
        )
          fieldErrors[f.name] = "Enter a whole amount in RWF.";
        else out[f.name] = Number(raw);
      } else if (f.kind === "datetime") {
        const at = new Date(raw);
        if (Number.isNaN(at.getTime()))
          fieldErrors[f.name] = "Enter a date and time.";
        else out[f.name] = at.toISOString();
      } else if (f.asBoolean) {
        out[f.name] = raw === "true";
      } else if (f.kind === "checks") {
        const valid = new Set((f.options ?? []).map((o) => o.value));
        const selected = raw.split(",").filter((v) => valid.has(v));
        if (!f.optional && selected.length === 0) fieldErrors[f.name] = "Required.";
        else out[f.name] = selected;
      } else {
        out[f.name] = raw;
      }
    }
    if (Object.keys(fieldErrors).length === 0 && props.checkBody)
      Object.assign(fieldErrors, props.checkBody(out));
    setErrors(fieldErrors);
    const first = Object.keys(fieldErrors)[0];
    if (first) document.getElementById(`f-${first}`)?.focus();
    return Object.keys(fieldErrors).length > 0 ? null : out;
  }

  async function poll(op: Operation) {
    const run = ++pollRun.current;
    let current = op;
    for (let i = 0; i < 20 && current.state === "PENDING"; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      if (pollRun.current !== run) return;
      try {
        current = await api<Operation>(
          current.statusUrl.replace(/^\/api\/v1/, ""),
        );
      } catch {
        break;
      }
      if (pollRun.current !== run) return;
      setOperation(current);
    }
    if (pollRun.current !== run) return;
    if (current.state !== "PENDING")
      announceStaff(
        current.outcome ??
          `${props.title}: ${current.state === "SUCCEEDED" ? "done" : "not completed"}.`,
      );
    router.refresh();
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || conflict) return;
    const payload = intent.current?.body ?? reviewing?.body ?? body();
    if (!payload) return;
    if (props.review && !reviewing && !intent.current) {
      setReviewing({ lines: props.review(payload), body: payload });
      return;
    }
    setBusy(true);
    setError(null);
    setConflict(false);
    intent.current ??= {
      key: newIdempotencyKey(),
      endpoint: props.endpoint,
      method: props.method ?? "POST",
      body: payload,
    };
    const original = intent.current;
    try {
      const result = await (props.request ?? api)<
        Operation | Record<string, unknown>
      >(
        original.endpoint,
        {
          method: original.method,
          idempotencyKey: original.key,
          body: original.body,
        },
      );
      intent.current = null;
      setUncertain(false);
      setReviewing(null);
      if (props.operation) {
        const op = result as Operation;
        setOperation(op);
        if (op.state === "PENDING") void poll(op);
        else {
          announceStaff(op.outcome ?? `${props.title}: done.`);
          router.refresh();
        }
      } else {
        setValues({});
        setErrors({});
        setOpen(false);
        router.refresh();
        succeeded();
      }
    } catch (e) {
      // Keep the key unless the server definitely refused the request (a 4xx answer);
      // after a network error or a gateway page the request may have been applied.
      const definitive = isDefiniteRejection(e);
      setUncertain(!definitive);
      if (definitive) intent.current = null;
      if (e instanceof ApiError) {
        setConflict(e.code === "VERSION_CONFLICT");
        setError(props.describeError ? props.describeError(e) : e.message);
        if (e.fieldErrors.length > 0) {
          setErrors(
            Object.fromEntries(e.fieldErrors.map((f) => [f.field, f.message])),
          );
          // The fields the server refused are shown again, so they can be corrected.
          if (definitive) setReviewing(null);
        }
        if (definitive && e.fieldErrors[0]) {
          const firstField = e.fieldErrors[0].field;
          requestAnimationFrame(() =>
            document.getElementById(`f-${firstField}`)?.focus(),
          );
        }
      } else {
        setError("Something went wrong. Please try again.");
      }
    } finally {
      setBusy(false);
    }
  }

  const describedBy = `${props.endpoint.replace(/[^a-z0-9]/gi, "-")}-summary`;
  const Frame = FRAME[props.alert ? "alert" : "dialog"];
  const locked = busy || uncertain || conflict;

  return (
    <Frame.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        if (next) {
          if (!Object.keys(values).length)
            setValues(initialValues(props.fields));
          if (operation?.state === "PENDING") void poll(operation);
        } else {
          pollRun.current++;
          if (operation && operation.state !== "PENDING") setOperation(null);
          if (!uncertain) setReviewing(null);
        }
      }}
    >
      <Frame.Trigger asChild>
        <Button
          variant={props.triggerVariant ?? "secondary"}
          aria-label={props.triggerAriaLabel}
          className={props.triggerClassName}
        >
          {props.triggerLabel}
        </Button>
      </Frame.Trigger>
      <Frame.Portal>
        <Frame.Overlay className={styles.dialogOverlay} />
        <Frame.Content
          className={styles.dialog}
          aria-describedby={describedBy}
        >
          <Frame.Title className="section-title">{props.title}</Frame.Title>
          <div id={describedBy}>
            {props.summary.map((line) => (
              <p key={line}>{line}</p>
            ))}
          </div>
          {props.warning ? (
            <Notice tone="warning" title={props.warning} />
          ) : null}
          {operation ? (
            <div className={styles.stack}>
              <Notice
                tone={
                  operation.state === "SUCCEEDED"
                    ? "success"
                    : operation.state === "FAILED"
                      ? "danger"
                      : "info"
                }
                title={
                  operation.state === "PENDING"
                    ? "Request recorded. Waiting for the result…"
                    : operation.state === "SUCCEEDED"
                      ? "Done"
                      : "Not completed"
                }
                role="status"
              >
                {operation.outcome ? <p>{operation.outcome}</p> : null}
              </Notice>
              <div className={styles.row}>
                <Frame.Close asChild>
                  <Button variant="secondary">Close</Button>
                </Frame.Close>
              </div>
            </div>
          ) : (
            <form className={styles.formGrid} onSubmit={submit} noValidate>
              {reviewing ? (
                <Notice tone="warning" title="Check before you confirm" role="alert">
                  {reviewing.lines.map((line) => (
                    <p key={line}>{line}</p>
                  ))}
                </Notice>
              ) : null}
              {(reviewing ? [] : props.fields).map((f) => {
                const common = {
                  id: `f-${f.name}`,
                  label: f.label,
                  help: f.help,
                  error: errors[f.name] ?? null,
                  optional: f.optional,
                  disabled: locked,
                };
                const value = values[f.name] ?? "";
                const set = (v: string) =>
                  setValues((prev) => ({ ...prev, [f.name]: v }));
                if (f.kind === "textarea")
                  return (
                    <TextAreaField
                      key={f.name}
                      {...common}
                      rows={3}
                      maxLength={500}
                      value={value}
                      onChange={(e) => set(e.target.value)}
                    />
                  );
                if (f.kind === "checks") {
                  const valid = new Set((f.options ?? []).map((o) => o.value));
                  const chosen = value
                    ? value.split(",").filter((v) => valid.has(v))
                    : [];
                  return (
                    <fieldset
                      key={f.name}
                      id={common.id}
                      tabIndex={-1}
                      className={styles.actionChecks}
                      aria-invalid={errors[f.name] ? true : undefined}
                      aria-describedby={
                        errors[f.name] ? `${common.id}-error` : undefined
                      }
                    >
                      <legend className="label-text">{f.label}</legend>
                      {f.options?.map((o) => (
                        <label key={o.value} className={styles.actionCheck}>
                          <input
                            type="checkbox"
                            checked={chosen.includes(o.value)}
                            disabled={common.disabled}
                            onChange={(e) =>
                              set(
                                (e.target.checked
                                  ? [...chosen, o.value]
                                  : chosen.filter((v) => v !== o.value)
                                ).join(","),
                              )
                            }
                          />
                          <span>{o.label}</span>
                        </label>
                      ))}
                      {f.help ? <p className="label-text muted">{f.help}</p> : null}
                      {errors[f.name] ? (
                        <p id={`${common.id}-error`} role="alert">
                          {errors[f.name]}
                        </p>
                      ) : null}
                    </fieldset>
                  );
                }
                if (f.kind === "select") {
                  return (
                    <div key={f.name} className={`${styles.stack} u-gap-4px`}>
                      <label htmlFor={common.id} className="label-text">
                        {f.label}
                      </label>
                      <select
                        id={common.id}
                        value={value}
                        disabled={common.disabled}
                        aria-invalid={errors[f.name] ? true : undefined}
                        aria-describedby={
                          errors[f.name] ? `${common.id}-error` : undefined
                        }
                        onChange={(e) => set(e.target.value)}
                        className={styles.selectCompact}
                      >
                        {f.options?.map((o) => (
                          <option key={o.value} value={o.value}>
                            {o.label}
                          </option>
                        ))}
                      </select>
                      {errors[f.name] ? (
                        <p id={`${common.id}-error`} role="alert">
                          {errors[f.name]}
                        </p>
                      ) : null}
                    </div>
                  );
                }
                return (
                  <TextField
                    key={f.name}
                    {...common}
                    type={f.kind === "datetime" ? "datetime-local" : "text"}
                    inputMode={f.kind === "amount" ? "numeric" : undefined}
                    value={value}
                    onChange={(e) => set(e.target.value)}
                  />
                );
              })}
              {uncertain ? (
                <Notice
                  tone="warning"
                  title="Outcome not confirmed"
                  role="status"
                >
                  <p>
                    Your original entries are locked. Check the outcome using
                    the same request before making another change. You can close
                    and reopen this dialog.
                  </p>
                </Notice>
              ) : null}
              {error ? (
                <Notice
                  tone="danger"
                  title={error}
                  role="alert"
                  actions={
                    conflict ? (
                      <Button
                        variant="secondary"
                        onClick={() => {
                          reset();
                          setOpen(false);
                          router.refresh();
                        }}
                      >
                        Reload the record
                      </Button>
                    ) : null
                  }
                />
              ) : null}
              <div className={styles.row}>
                <Frame.Close asChild>
                  <Button variant="secondary">
                    {uncertain ? "Close" : "Cancel"}
                  </Button>
                </Frame.Close>
                {reviewing && !uncertain ? (
                  <Button
                    variant="secondary"
                    disabled={busy || conflict}
                    onClick={() => {
                      setReviewing(null);
                      setError(null);
                    }}
                  >
                    Back
                  </Button>
                ) : null}
                <Button type="submit" busy={busy} disabled={conflict}>
                  {uncertain ? "Check action outcome" : props.confirmLabel}
                </Button>
              </div>
            </form>
          )}
        </Frame.Content>
      </Frame.Portal>
    </Frame.Root>
  );
}
