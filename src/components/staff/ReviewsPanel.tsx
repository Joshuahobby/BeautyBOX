"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Outcome } from "@/components/account/Outcome";
import { Stars } from "@/components/market/Stars";
import { Notice } from "@/components/ui/Notice";
import { api, ApiError } from "@/lib/api-client";
import { formatKigaliDateTime } from "@/messages";
import { changesReview, type ReviewDecision } from "@/modules/reviews/decisions";
import type { StaffReview } from "@/modules/reviews/moderation";
import { ActionDialog } from "./ActionDialog";
import { REPORT_REASON_LABEL, REVIEW_FLAG_LABEL, REVIEW_RATING_LABEL, REVIEW_TEXT_LABEL } from "./labels";
import staff from "./Staff.module.css";
import styles from "./Vendors.module.css";

const CHANGED = "This review changed since you opened it.";
const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

type Change = { label: string; does: string; done: string };
const CHANGES: Record<Exclude<ReviewDecision, "KEEP">, Change> = {
  PUBLISH_TEXT: { label: "Publish words", does: "Shoppers can read the words and the name.", done: "The words are public." },
  HIDE_TEXT: { label: "Hide words", does: "Shoppers cannot read the words or the name. The stars are not changed.", done: "The words are hidden." },
  HIDE_REVIEW: { label: "Hide review", does: "The review is not shown and its stars do not count.", done: "The review is hidden." },
  RESTORE: { label: "Show again", does: "The review is shown and its stars count. Words that wait for a check still wait.", done: "The review is shown." },
};
const KEEP: Change = { label: "Keep as it is", does: "Nothing changes for shoppers. The reports are closed.", done: "The review stays as it is." };

/** The server offers every decision that says what is already so. For staff they are all one: keep it. */
function choices(review: StaffReview): (Change & { decision: ReviewDecision })[] {
  const changing = review.decisions.filter((decision) => changesReview(review, decision));
  const keeping = review.decisions.filter((decision) => !changesReview(review, decision));
  const keep = keeping.find((decision) => decision === "KEEP") ?? keeping[0];
  return [
    ...changing.flatMap((decision) => (decision === "KEEP" ? [] : [{ ...CHANGES[decision], decision }])),
    ...(keep ? [{ ...KEEP, decision: keep }] : []),
  ];
}

function State({ review }: { review: StaffReview }) {
  if (review.removed) return <span className={styles.badge}>Removed by the shopper</span>;
  const [rating, tone] = REVIEW_RATING_LABEL[review.ratingState];
  const [words, wordsTone] = REVIEW_TEXT_LABEL[review.textState];
  return (
    <span className={styles.badges}>
      <span className={BADGE[tone]}>{rating}</span>
      <span className={BADGE[wordsTone]}>{words}</span>
      {review.flag ? <span className={styles.badgeWarn}>{REVIEW_FLAG_LABEL[review.flag] ?? review.flag}</span> : null}
    </span>
  );
}

const Reports = ({ review }: { review: StaffReview }) =>
  review.openReports > 0 ? (
    <>
      {review.openReports} open: {review.reportReasons.map((reason) => REPORT_REASON_LABEL[reason] ?? reason).join(", ")}
    </>
  ) : (
    <>None</>
  );

/** Plain text from a shopper, whole: never HTML and never a link. */
const Words = ({ review }: { review: StaffReview }) => (
  <>
    <Stars stars={review.stars} />
    {review.body ? <p className={styles.quote}>{review.body}</p> : <p className="muted">No words, only stars.</p>}
    {review.displayName ? <p>Name: {review.displayName}</p> : null}
  </>
);

/**
 * Staff → Reviews: one page of the list, each review with the decisions it can take now. Cards below 768 px,
 * table rows from 768 px, as in Moderation.
 */
export function ReviewsPanel({ items, label, empty }: { items: StaffReview[]; label: string; empty: { title: string; text: string } }) {
  const router = useRouter();
  // A decision on words that somebody changed meanwhile. The message waits for the list that was read again.
  const [changed, setChanged] = useState<{ title: string; before: StaffReview[] } | null>(null);

  // Decided or refused just now, and not read again yet: the new list would close a dialog opened meanwhile.
  const [old, setOld] = useState<{ reviewId: string; before: StaffReview[] } | null>(null);

  const decide =
    (review: StaffReview): typeof api =>
    async (path, options) => {
      try {
        const answer = await api<never>(path, options);
        setChanged(null);
        setOld({ reviewId: review.reviewId, before: items });
        return answer;
      } catch (error) {
        if (error instanceof ApiError && error.status === 409 && error.code !== "IDEMPOTENCY_CONFLICT") {
          setChanged({ title: review.about.title, before: items });
          setOld({ reviewId: review.reviewId, before: items });
          router.refresh();
        }
        throw error;
      }
    };

  // The key closes a dialog about a review that is no longer as it was read.
  const decisions = (review: StaffReview) => (
    <fieldset
      className={`${styles.actions} ${styles.decisions}`}
      disabled={old?.before === items && old.reviewId === review.reviewId}
      key={[review.version, review.openReports, ...review.decisions].join()}
    >
      {choices(review).map((choice) => (
        <ActionDialog
          key={choice.label}
          triggerLabel={choice.label}
          triggerAriaLabel={`${choice.label}: review of ${review.about.title}, order ${review.orderReference}`}
          title={choice.label}
          summary={[`${review.stars} out of 5 stars for ${review.about.title}, order ${review.orderReference}.`, choice.does]}
          endpoint={`/staff/reviews/${review.reviewId}/decision`}
          staticBody={{ decision: choice.decision, expectedVersion: review.version }}
          fields={[{ name: "reason", label: "Reason", kind: "textarea", help: "For our own records. The shopper does not see it." }]}
          confirmLabel={choice.label}
          successMessage={choice.done}
          request={decide(review)}
          describeError={(error) => (error.code === "VERSION_CONFLICT" ? CHANGED : error.message)}
        />
      ))}
    </fieldset>
  );
  const about = (review: StaffReview) => (review.kind === "PRODUCT" ? `Product of ${review.about.shopName}` : "Shop");
  const written = (review: StaffReview) => formatKigaliDateTime(review.updatedAt);

  return (
    <>
      {changed && changed.before !== items ? (
        <Outcome>
          <Notice tone="warning" role="alert" title={`The review of ${changed.title} changed since you opened it.`}>
            <p>Read it again as it is now before you decide. If it is not in this list, look under All.</p>
          </Notice>
        </Outcome>
      ) : null}
      {items.length === 0 ? (
        <div className={styles.empty}>
          <strong>{empty.title}</strong>
          <span>{empty.text}</span>
        </div>
      ) : (
        <>
          <ul className={staff.mobileOrderList} aria-label={label}>
            {items.map((review) => (
              <li key={review.reviewId}>
                <strong className={styles.reviewTitle}>{review.about.title}</strong>
                <Words review={review} />
                <State review={review} />
                <dl>
                  <dt>About</dt>
                  <dd>{about(review)}</dd>
                  <dt>Order</dt>
                  <dd className="tabular">{review.orderReference}</dd>
                  <dt>Written</dt>
                  <dd>{written(review)}</dd>
                  <dt>Reports</dt>
                  <dd>
                    <Reports review={review} />
                  </dd>
                </dl>
                {decisions(review)}
              </li>
            ))}
          </ul>
          <div className={`${staff.tableRegion} ${staff.orderTable}`} role="region" aria-label={label} tabIndex={0}>
            <table className={staff.table}>
              <thead>
                <tr>
                  <th scope="col">Review</th>
                  <th scope="col">About</th>
                  <th scope="col">State and reports</th>
                  <th scope="col">Decision</th>
                </tr>
              </thead>
              <tbody>
                {items.map((review) => (
                  <tr key={review.reviewId}>
                    <td className={styles.reviewCell}>
                      <Words review={review} />
                    </td>
                    <td className={styles.aboutCell}>
                      <strong className={styles.reviewTitle}>{review.about.title}</strong>
                      <br />
                      <span className="label-text muted">
                        {about(review)}
                        <br />
                        Order <span className="tabular">{review.orderReference}</span>
                        <br />
                        {written(review)}
                      </span>
                    </td>
                    <td>
                      <State review={review} />
                      <p className="label-text">
                        Reports: <Reports review={review} />
                      </p>
                    </td>
                    <td>{decisions(review)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}
