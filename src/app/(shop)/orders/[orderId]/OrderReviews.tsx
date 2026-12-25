"use client";

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { AlertDialog } from "radix-ui";
import { CheckCircle2 } from "lucide-react";
import { AccountError } from "@/components/account/AccountError";
import { SaveOrderButton } from "@/components/account/ClaimOrder";
import { focusSoon } from "@/components/account/CodeField";
import { Outcome } from "@/components/account/Outcome";
import accountStyles from "@/components/account/Account.module.css";
import styles from "@/components/market/Reviews.module.css";
import { Stars } from "@/components/market/Stars";
import { Button, ButtonLink } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import { REFUSED, reviewState } from "@/lib/review-words";
import { signInHref } from "@/lib/shopper-account";
import type { ReviewableOrder } from "@/modules/reviews/reviews";
import { type Draft, draftOf, ReviewDrawer, ReviewForm, type ReviewPart, reviewPath } from "./ReviewDrawer";
import orderStyles from "./order.module.css";

// The reviews of a delivered order, on its own page (Phase 2 M4b, DR-204). Only while reviews and shopper
// accounts are on: the page does not draw this otherwise.

const partsOf = (order: ReviewableOrder): ReviewPart[] => [
  ...order.products.map(({ orderLineId, ...part }) => ({ ...part, kind: "PRODUCT" as const, id: orderLineId })),
  ...order.shops.map(({ vendorOrderId, ...part }) => ({ ...part, kind: "SHOP" as const, id: vendorOrderId })),
];
/** The same answer with one part of it changed. */
const withPart = (order: ReviewableOrder, id: string, change: Partial<Pick<ReviewPart, "review" | "expectedVersion">>): ReviewableOrder => ({
  ...order,
  products: order.products.map((part) => (part.orderLineId === id ? { ...part, ...change } : part)),
  shops: order.shops.map((part) => (part.vendorOrderId === id ? { ...part, ...change } : part)),
});

const without = (drafts: Record<string, Draft>, id: string) => Object.fromEntries(Object.entries(drafts).filter(([other]) => other !== id));

/** Asks first. The words go; the stars stop counting. */
function RemoveReview({ part, orderId, onRemoved }: { part: ReviewPart; orderId: string; onRemoved: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  async function remove() {
    setBusy(true);
    setError(null);
    try {
      await api(reviewPath(orderId, part), { method: "DELETE" });
      await onRemoved();
      setOpen(false);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        setOpen(next);
        setError(null);
      }}
    >
      <AlertDialog.Trigger asChild>
        <Button variant="quiet">
          Remove<span className="visually-hidden"> your review of {part.title}</span>
        </Button>
      </AlertDialog.Trigger>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className={styles.overlay} />
        <AlertDialog.Content aria-modal="true" className={styles.dialog}>
          <AlertDialog.Title className="section-title">Remove your review?</AlertDialog.Title>
          <AlertDialog.Description>Your stars stop counting.</AlertDialog.Description>
          <AccountError error={error} next={`/orders/${orderId}`} />
          <div className={styles.actions}>
            <Button busy={busy} busyLabel="Removing" onClick={() => void remove()}>
              Remove review
            </Button>
            <AlertDialog.Cancel asChild>
              <Button variant="secondary" disabled={busy}>
                Keep it
              </Button>
            </AlertDialog.Cancel>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

export function OrderReviews({
  order,
  who,
  initial,
}: {
  order: { id: string; reference: string };
  /** Nobody signed in, an order that no account has saved yet, or one saved to this account. */
  who: "guest" | "unsaved" | "mine";
  /** What can be reviewed, for "mine". Null when it could not be read. */
  initial: ReviewableOrder | null;
}) {
  const router = useRouter();
  const [newer, setNewer] = useState<ReviewableOrder | null>(null);
  const [loading, setLoading] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  // The parts the open drawer asks about, one at a time; whether the last one was saved, and whether any was.
  const [asking, setAsking] = useState<{ ids: string[]; at: number; saved: boolean; any: boolean } | null>(null);
  const [sending, setSending] = useState(false);
  const [done, setDone] = useState<{ text: string; times: number } | null>(null);
  // Where the focus goes when the drawer closes without an outcome.
  const opener = useRef("");

  const data = newer ?? initial;
  const parts = data ? partsOf(data) : [];
  const current = asking ? parts.find((part) => part.id === asking.ids[asking.at]) : undefined;
  const say = (text: string) => setDone((before) => ({ text, times: (before?.times ?? 0) + 1 }));

  async function load(): Promise<boolean> {
    try {
      setNewer(await api<ReviewableOrder>(`/orders/${order.id}/reviews`));
      return true;
    } catch {
      return false;
    }
  }

  function open(part: ReviewPart) {
    const others = part.review ? [] : parts.filter((other) => other.id !== part.id && other.canReview && !other.review);
    opener.current = `review-${part.id}`;
    setDone(null);
    setAsking({ ids: [part.id, ...others.map((other) => other.id)], at: 0, saved: false, any: false });
  }
  function close(any: boolean) {
    setAsking(null);
    if (any) say("Thank you for your review.");
  }
  /** The next one, or the end. `saved` is about the one the shopper just left. */
  function next(saved: boolean) {
    if (!asking) return;
    const any = asking.any || saved;
    if (asking.at + 1 === asking.ids.length) return close(any);
    setAsking({ ...asking, at: asking.at + 1, saved, any });
    focusSoon("review-title");
  }

  const heading = (
    <h2 id="reviews-title" tabIndex={-1} className={orderStyles.cardHeading}>
      Reviews
    </h2>
  );
  const outcome = done ? (
    <Outcome key={done.times}>
      <span className={accountStyles.saved} role="status">
        <CheckCircle2 size={20} aria-hidden="true" /> {done.text}
      </span>
    </Outcome>
  ) : null;

  if (who !== "mine")
    return (
      <section className={orderStyles.cardSection} aria-labelledby="reviews-title">
        {heading}
        {who === "guest" ? (
          <div>
            <ButtonLink href={signInHref(`/orders/${order.id}`)} reload variant="secondary">
              Sign in to write a review
            </ButtonLink>
          </div>
        ) : (
          (outcome ?? (
            <>
              <p className={orderStyles.sectionLead}>Save this order to your account to write a review.</p>
              <div className="stack-3">
                <SaveOrderButton
                  order={order}
                  next={`/orders/${order.id}`}
                  onSaved={() => {
                    say("Saved to your account");
                    // The page then draws the list below the outcome.
                    router.refresh();
                  }}
                />
              </div>
            </>
          ))
        )}
      </section>
    );

  if (!data)
    return (
      <section className={orderStyles.cardSection} aria-labelledby="reviews-title">
        {heading}
        {outcome}
        <Notice
          tone="warning"
          title="We could not load your reviews."
          role="status"
          actions={
            <Button
              variant="secondary"
              busy={loading}
              busyLabel="Loading"
              onClick={async () => {
                setLoading(true);
                if (await load()) focusSoon("reviews-title");
                setLoading(false);
              }}
            >
              Try again
            </Button>
          }
        />
      </section>
    );

  const shown = parts.filter((part) => part.review || part.refusal !== "TOO_LATE");
  return (
    <section className={orderStyles.cardSection} aria-labelledby="reviews-title">
      {heading}
      {outcome}
      <ul className={styles.parts}>
        {shown.map((part) => {
          const { review } = part;
          return (
            <li key={part.id}>
              <div className={styles.part}>
                <strong>
                  {part.kind === "SHOP" ? "Shop: " : ""}
                  {part.title}
                </strong>
                {review ? (
                  <>
                    <Stars stars={review.stars} />
                    <p>{reviewState(review)}</p>
                  </>
                ) : null}
                {part.refusal ? <p>{REFUSED[part.refusal]}</p> : null}
              </div>
              {part.canReview || review ? (
                <div className={styles.partActions}>
                  {part.canReview ? (
                    <Button id={`review-${part.id}`} variant="secondary" onClick={() => open(part)}>
                      {review ? "Edit your review" : "Write a review"}
                      <span className="visually-hidden"> of {part.title}</span>
                    </Button>
                  ) : null}
                  {review ? (
                    <RemoveReview
                      part={part}
                      orderId={order.id}
                      onRemoved={async () => {
                        // Writing it again has to name the version that the removal made.
                        if (!(await load())) setNewer(withPart(data, part.id, { review: null, expectedVersion: review.version + 1 }));
                        setDrafts((before) => without(before, part.id));
                        say("Your review is removed.");
                      }}
                    />
                  ) : null}
                </div>
              ) : null}
            </li>
          );
        })}
      </ul>
      {shown.length < parts.length ? <p className={orderStyles.sectionLead}>{REFUSED.TOO_LATE}</p> : null}

      {asking && current ? (
        <ReviewDrawer
          part={current}
          step={{ at: asking.at + 1, of: asking.ids.length }}
          saved={asking.saved}
          busy={sending}
          onClose={() => close(asking.any)}
          onCloseFocus={() => {
            if (!document.activeElement || document.activeElement === document.body) document.getElementById(opener.current)?.focus();
          }}
        >
          <ReviewForm
            key={current.id}
            orderId={order.id}
            part={current}
            draft={drafts[current.id] ?? draftOf(current.review)}
            onChange={(draft) => setDrafts((before) => ({ ...before, [current.id]: draft }))}
            onSaved={(review) => {
              setNewer(withPart(data, current.id, { review, expectedVersion: review.version }));
              setDrafts((before) => without(before, current.id));
              next(true);
            }}
            onReload={load}
            busy={sending}
            onBusy={setSending}
            cancel={
              <Button variant="secondary" disabled={sending} onClick={() => next(false)}>
                {asking.ids.length > 1 ? "Skip" : "Cancel"}
              </Button>
            }
          />
        </ReviewDrawer>
      ) : null}
    </section>
  );
}
