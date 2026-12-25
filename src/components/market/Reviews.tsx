"use client";

import { useState } from "react";
import { BadgeCheck } from "lucide-react";
import { focusSoon } from "@/components/account/CodeField";
import { Button } from "@/components/ui/Button";
import { Notice } from "@/components/ui/Notice";
import { api } from "@/lib/api-client";
import { monthInWords } from "@/lib/review-words";
import type { PublicReview, PublicReviews } from "@/modules/reviews/public";
import { ReportReviewDialog } from "./ReportReviewDialog";
import styles from "./Reviews.module.css";
import { Rating, Stars } from "./Stars";

const TRY_AGAIN = "reviews-try-again";

/**
 * What customers say about a product or a shop (Phase 2 M4b, DR-204). The names and the words are plain text
 * from shoppers: never HTML, and no address in them becomes a link.
 */
export function Reviews({
  of,
  slug,
  first,
  rating,
}: {
  of: "product" | "shop";
  slug: string;
  /** The newest ones, from the server. Null when they could not be read. */
  first: PublicReviews | null;
  /** As the product or the shop itself gives it, for when the list could not be read. */
  rating: { ratingCount?: number; ratingAverage?: number | null };
}) {
  const [list, setList] = useState(first);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(first === null);
  const [reporting, setReporting] = useState<PublicReview | null>(null);
  const path = `${of === "product" ? "/catalog/products" : "/shops"}/${encodeURIComponent(slug)}/reviews`;

  async function more() {
    setBusy(true);
    try {
      const next = await api<PublicReviews>(path + (list?.nextCursor ? `?cursor=${list.nextCursor}` : ""));
      const known = new Set(list?.items.map((review) => review.reviewId));
      const added = next.items.filter((review) => !known.has(review.reviewId));
      setList({ ...next, items: [...(list?.items ?? []), ...added] });
      setFailed(false);
      focusSoon(added[0] ? `review-${added[0].reviewId}` : "reviews-list");
    } catch {
      setFailed(true);
      // It takes the place of the button that was pressed.
      focusSoon(TRY_AGAIN);
    } finally {
      setBusy(false);
    }
  }

  const { ratingCount, ratingAverage } = list ?? rating;
  return (
    <div id="reviews-list" tabIndex={-1} className={styles.reviews}>
      <Rating ratingCount={ratingCount} ratingAverage={ratingAverage} />
      {list && list.items.length === 0 ? <p className={styles.none}>{of === "product" ? "No reviews yet" : "New shop"}</p> : null}
      {list && list.items.length > 0 ? (
        <ul className={styles.list}>
          {list.items.map((review) => (
            <li key={review.reviewId} id={`review-${review.reviewId}`} tabIndex={-1}>
              <div className={styles.head}>
                <Stars stars={review.stars} />
                <strong>{review.displayName ?? "Verified buyer"}</strong>
              </div>
              {review.body ? <p className={styles.words}>{review.body}</p> : null}
              <div className={styles.foot}>
                <span className={styles.verified}>
                  <BadgeCheck size={16} aria-hidden="true" /> {review.label}
                </span>
                <span>{monthInWords(review.month)}</span>
                <button type="button" id={`report-${review.reviewId}`} className={styles.report} onClick={() => setReporting(review)}>
                  Report<span className="visually-hidden"> the review by {review.displayName ?? "a verified buyer"}, {monthInWords(review.month)}</span>
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {failed ? (
        <Notice
          tone="warning"
          role="alert"
          title={list ? "We could not load more reviews." : "We could not load the reviews."}
          actions={
            <Button id={TRY_AGAIN} variant="secondary" busy={busy} busyLabel="Loading" onClick={() => void more()}>
              Try again
            </Button>
          }
        />
      ) : list?.nextCursor ? (
        <div>
          <Button variant="secondary" busy={busy} busyLabel="Loading" onClick={() => void more()}>
            Load more<span className="visually-hidden"> reviews</span>
          </Button>
        </div>
      ) : null}
      {reporting ? (
        <ReportReviewDialog
          of={of}
          reviewId={reporting.reviewId}
          onClose={() => setReporting(null)}
          onCloseFocus={() => document.getElementById(`report-${reporting.reviewId}`)?.focus()}
        />
      ) : null}
    </div>
  );
}
