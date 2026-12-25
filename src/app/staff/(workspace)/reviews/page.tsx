import Link from "next/link";
import { ReviewsPanel } from "@/components/staff/ReviewsPanel";
import { Notice } from "@/components/ui/Notice";
import { REVIEW_FILTERS, type ReviewFilter, staffReviews } from "@/modules/reviews/moderation";
import { currentSettings } from "@/modules/settings/settings";
import { isDomainError } from "@/modules/shared/errors";
import { staffPageAccess } from "@/server/staff-page";
import styles from "@/components/staff/Vendors.module.css";

export const dynamic = "force-dynamic";

const TAB_LABEL: Record<ReviewFilter, string> = { WAITING: "Waiting for a check", REPORTED: "Reported", ALL: "All" };
const EMPTY: Record<ReviewFilter, string> = {
  WAITING: "No reviews are waiting for a check.",
  REPORTED: "No reviews have an open report.",
  ALL: "No reviews are written yet.",
};
const LIST_LABEL: Record<ReviewFilter, string> = { WAITING: "Reviews to check", REPORTED: "Reported reviews", ALL: "All reviews" };

// Staff → Reviews (Phase 2 M4b, DR-204): the words of a review are read here before shoppers see them, a
// seller's review before it counts, and reports are answered. The one waiting longest comes first.
export default async function ReviewsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const access = await staffPageAccess("reviews.moderate");
  if (access.kind === "NONE") return null;
  if (access.kind === "FORBIDDEN") return <Notice tone="warning" title="Your role does not include checking reviews." />;
  if (!(await currentSettings()).reviewsEnabled) return <Notice tone="info" title="Verified reviews are off." />;
  const sp = await searchParams;
  const filter = REVIEW_FILTERS.find((value) => value === sp.filter) ?? "WAITING";
  const cursor = typeof sp.cursor === "string" && sp.cursor ? sp.cursor : undefined;
  const read = (from?: string) => staffReviews(access.staff, { filter, cursor: from, limit: 25 });
  // A cursor that is not ours starts again from the first page.
  const page = await read(cursor).catch((error: unknown) => {
    if (cursor && isDomainError(error) && error.code === "VALIDATION_ERROR") return read();
    throw error;
  });

  const href = (to: ReviewFilter, next?: string | null) => {
    const params = new URLSearchParams();
    if (to !== "WAITING") params.set("filter", to);
    if (next) params.set("cursor", next);
    const query = params.toString();
    return "/staff/reviews" + (query ? "?" + query : "");
  };

  return (
    <div className={styles.workspace}>
      <div className={styles.header}>
        <h1 className="page-title">Reviews</h1>
        <p className={styles.intro}>
          Read the words before shoppers do, and look at reviews that were reported. Do not publish private information, insults or words that are not about the product or the shop. A low rating is no reason to hide a review.
        </p>
      </div>

      <nav aria-label="Filter reviews">
        <ul className={styles.tabs}>
          {REVIEW_FILTERS.map((tab) => (
            <li key={tab}>
              <Link href={href(tab)} aria-current={filter === tab ? "page" : undefined}>
                {TAB_LABEL[tab]}
              </Link>
            </li>
          ))}
        </ul>
      </nav>

      <ReviewsPanel
        key={`${filter} ${cursor ?? ""}`}
        items={page.items}
        label={LIST_LABEL[filter]}
        empty={{ title: TAB_LABEL[filter], text: cursor ? "No reviews on this page. Go back to the first reviews to continue." : EMPTY[filter] }}
      />

      <div className={styles.pagination}>
        {cursor ? <Link href={href(filter)}>First reviews</Link> : null}
        {page.nextCursor ? <Link href={href(filter, page.nextCursor)}>Next reviews</Link> : null}
      </div>
    </div>
  );
}
