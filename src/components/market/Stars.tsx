import { Star } from "lucide-react";
import { customers, STARS } from "@/lib/review-words";
import styles from "./Reviews.module.css";

/** One review's stars: filled in or an outline, and the number in words for who cannot see them. */
export function Stars({ stars }: { stars: number }) {
  return (
    <span className={styles.stars}>
      {STARS.map((star) => (
        <Star key={star} size={18} aria-hidden="true" fill={star <= stars ? "currentColor" : "none"} />
      ))}
      <span className="visually-hidden">{stars} out of 5 stars</span>
    </span>
  );
}

/**
 * "4.6 from 12 customers". Nothing without a rating: also for a product from the offline copy, which has no
 * rating fields.
 */
export function Rating({ ratingCount, ratingAverage }: { ratingCount?: number; ratingAverage?: number | null }) {
  if (!ratingCount || ratingAverage === null || ratingAverage === undefined) return null;
  return (
    <span className={styles.rating}>
      <Star size={18} aria-hidden="true" fill="currentColor" />
      <span>
        <strong className="tabular">{ratingAverage.toFixed(1)}</strong> <span className="visually-hidden">out of 5 stars </span>
        {customers(ratingCount)}
      </span>
    </span>
  );
}
