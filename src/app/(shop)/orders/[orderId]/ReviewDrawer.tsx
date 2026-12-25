"use client";

import { useRef, useState } from "react";
import { Dialog } from "radix-ui";
import { AlertCircle, Star, X } from "lucide-react";
import { AccountError } from "@/components/account/AccountError";
import { focusSoon } from "@/components/account/CodeField";
import styles from "@/components/market/Reviews.module.css";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { TextAreaField, TextField } from "@/components/ui/TextField";
import { api, ApiError, isDefiniteRejection, newIdempotencyKey } from "@/lib/api-client";
import { characters, starLabel, STARS, type StarCount } from "@/lib/review-words";
import { cleanText } from "@/modules/customers/text";
import type { ReviewableOrder, ReviewView } from "@/modules/reviews/reviews";

/** One thing on the order that has, or can get, a review: a product or a shop. */
export type ReviewPart = Pick<ReviewableOrder["shops"][number], "title" | "canReview" | "refusal" | "review" | "expectedVersion"> & {
  kind: ReviewView["kind"];
  id: string;
};
export const reviewPath = (orderId: string, part: ReviewPart) =>
  `/orders/${orderId}/reviews/${part.kind === "PRODUCT" ? "products" : "shops"}/${part.id}`;

/** What is typed. It is kept in the page only, never in browser storage. */
export type Draft = {
  stars: StarCount | null;
  body: string;
  displayName: string;
  /** The last try, while it may have worked without an answer: the same review is sent again with the same key. */
  sent?: { key: string; body: string };
};
export const draftOf = (review: ReviewView | null): Draft => ({
  stars: STARS.find((stars) => stars === review?.stars) ?? null,
  body: review?.body ?? "",
  displayName: review?.displayName ?? "",
});

const MAX = { body: 1000, displayName: 40 };
const FIELDS = ["stars", "body", "displayName"] as const;
type Errors = Partial<Record<(typeof FIELDS)[number], string>>;
const ID = { stars: "review-stars-1", body: "review-body", displayName: "review-name" };

/** What the server keeps of it, and counts: without spaces in a row and without what cannot be seen. */
const kept = (draft: Draft) => ({ body: cleanText(draft.body, { lines: true }), displayName: cleanText(draft.displayName) });

function check(draft: Draft): Errors {
  const errors: Errors = {};
  if (!draft.stars) errors.stars = "Choose 1 to 5 stars.";
  const words = kept(draft);
  for (const field of ["body", "displayName"] as const)
    if (characters(words[field]) > MAX[field]) errors[field] = `Use ${MAX[field]} characters or fewer.`;
  return errors;
}

function StarChoice({
  value,
  onChange,
  error,
  readOnly,
}: {
  value: StarCount | null;
  onChange: (stars: StarCount) => void;
  error?: string;
  readOnly: boolean;
}) {
  return (
    <div className={styles.field}>
      <p id="review-stars-label" className={styles.label}>
        Your stars
      </p>
      <div
        role="radiogroup"
        aria-labelledby="review-stars-label"
        aria-required="true"
        aria-readonly={readOnly || undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? "review-stars-error" : undefined}
        className={styles.choice}
      >
        {STARS.map((stars) => (
          <label key={stars}>
            <input
              type="radio"
              id={`review-stars-${stars}`}
              name="stars"
              value={stars}
              checked={value === stars}
              onChange={() => onChange(stars)}
            />
            <Star size={32} aria-hidden="true" fill={value !== null && stars <= value ? "currentColor" : "none"} />
            <span className="visually-hidden">{starLabel(stars)}</span>
          </label>
        ))}
      </div>
      {error ? (
        <p id="review-stars-error" className={styles.error}>
          <AlertCircle size={16} aria-hidden="true" />
          {error}
        </p>
      ) : (
        <p aria-hidden="true" className={styles.help}>
          {value ? starLabel(value) : "Choose 1 to 5 stars."}
        </p>
      )}
    </div>
  );
}

/**
 * Writes or changes the review of one part of an order. The caller holds what is typed, so it survives a
 * failed save, a skip and a closed drawer, with the key of a try that got no answer; and it goes with the page. Give it the part's id as `key`.
 */
export function ReviewForm({
  orderId,
  part,
  draft,
  onChange,
  onSaved,
  onReload,
  busy,
  onBusy,
  cancel,
}: {
  orderId: string;
  part: ReviewPart;
  draft: Draft;
  onChange: (draft: Draft) => void;
  onSaved: (review: ReviewView) => void;
  /** Reads the order's reviews again, and the version that the next save has to name. Throws when it cannot. */
  onReload: () => Promise<unknown>;
  /** Being sent. The caller holds it, because nothing may close or skip the form meanwhile. */
  busy: boolean;
  onBusy: (busy: boolean) => void;
  cancel: React.ReactNode;
}) {
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState<"changed" | "gone" | null>(null);
  const lock = useRef(false);

  function set(next: Partial<Draft>) {
    // What is on its way is what the shopper reads. (A radio button has no readOnly of its own.)
    if (busy) return;
    setErrors((before) => ({ ...before, ...Object.fromEntries(Object.keys(next).map((field) => [field, undefined])) }));
    onChange({ ...draft, ...next });
  }
  function show(found: Errors) {
    setErrors(found);
    const first = FIELDS.find((field) => found[field]);
    if (first) focusSoon(first === "stars" && draft.stars ? `review-stars-${draft.stars}` : ID[first]);
    return first !== undefined;
  }

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (lock.current || show(check(draft))) return;
    lock.current = true;
    onBusy(true);
    setError(null);
    setNotice(null);
    const words = kept(draft);
    const body = {
      stars: draft.stars,
      ...(words.body ? { body: draft.body } : {}),
      ...(words.displayName ? { displayName: draft.displayName } : {}),
      expectedVersion: part.expectedVersion,
    };
    const same = JSON.stringify(body);
    const sent = draft.sent?.body === same ? draft.sent : { key: newIdempotencyKey(), body: same };
    // From here on it is what the shopper wants, also where they left the old review as it was.
    onChange({ ...draft, sent });
    try {
      onSaved(await api<ReviewView>(reviewPath(orderId, part), { method: "PUT", body, idempotencyKey: sent.key }));
    } catch (e) {
      if (isDefiniteRejection(e)) onChange({ ...draft, sent: undefined });
      if (e instanceof ApiError && e.code === "VERSION_CONFLICT") {
        // Without the new version the next save is refused again, so the shopper is not told to send it.
        try {
          await onReload();
          setNotice("changed");
        } catch (failed) {
          setError(failed);
        }
      } else if (e instanceof ApiError && e.status === 404) setNotice("gone");
      else if (!(e instanceof ApiError) || !show(Object.fromEntries(e.fieldErrors.map(({ field, message }) => [field, message])))) setError(e);
    } finally {
      lock.current = false;
      onBusy(false);
    }
  }

  const written = characters(kept(draft).body);
  return (
    <form className={styles.form} onSubmit={send} noValidate>
      <StarChoice value={draft.stars} onChange={(stars) => set({ stars })} error={errors.stars} readOnly={busy} />
      <p id="review-rule" className={styles.help}>
        Do not write phone numbers, e-mail addresses, links or order numbers. We check your words before other shoppers see them.
      </p>
      <TextAreaField
        id={ID.body}
        label="Your words"
        optional
        rows={4}
        readOnly={busy}
        value={draft.body}
        onChange={(event) => set({ body: event.target.value })}
        error={errors.body}
        help={`${written} of ${MAX.body} characters`}
        aria-describedby={`${errors.body ? `${ID.body}-error ` : ""}review-rule ${ID.body}-help`}
      />
      <TextField
        id={ID.displayName}
        label="Your name"
        optional
        autoComplete="nickname"
        readOnly={busy}
        value={draft.displayName}
        onChange={(event) => set({ displayName: event.target.value })}
        error={errors.displayName}
        help="Shown only together with your words, after we check them. Leave it empty to stay unnamed."
      />
      {notice === "changed" ? (
        <Notice tone="warning" role="alert" title="This review changed since you opened it.">
          <p>What you typed is still here. Check it and send it again.</p>
        </Notice>
      ) : null}
      {notice === "gone" ? <Notice tone="danger" role="alert" title="You cannot review this here any more. Reload the page." /> : null}
      <AccountError error={error} next={`/orders/${orderId}`} />
      <div className={styles.actions}>
        <Button type="submit" busy={busy} busyLabel="Sending">
          Send review
        </Button>
        {cancel}
      </div>
    </form>
  );
}

/** The drawer around the form: a sheet from below on a phone, a dialog on a wider screen. */
export function ReviewDrawer({
  part,
  step,
  saved,
  busy,
  onClose,
  onCloseFocus,
  children,
}: {
  part: ReviewPart;
  /** Where this one is among those the shopper is asked about, one at a time. */
  step: { at: number; of: number };
  /** The one before was just saved. */
  saved: boolean;
  busy: boolean;
  onClose: () => void;
  onCloseFocus: () => void;
  children: React.ReactNode;
}) {
  return (
    <Dialog.Root open onOpenChange={(open) => (open || busy ? undefined : onClose())}>
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          aria-modal="true"
          aria-describedby={undefined}
          className={styles.drawer}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            focusSoon("review-title");
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            onCloseFocus();
          }}
        >
          <div className={styles.drawerHead}>
            <Dialog.Title id="review-title" tabIndex={-1} className={styles.drawerTitle}>
              {part.review ? "Edit your review" : "Write a review"}
              <span className="visually-hidden"> of </span>
              <span className={styles.subject}>{part.title}</span>
            </Dialog.Title>
            <Dialog.Close className={styles.close} aria-label="Close" disabled={busy}>
              <X size={22} aria-hidden="true" />
            </Dialog.Close>
          </div>
          <p role="status" className={styles.help}>
            {saved ? "Your last review is saved. " : ""}
            {step.of > 1 ? `${step.at} of ${step.of}` : ""}
          </p>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
