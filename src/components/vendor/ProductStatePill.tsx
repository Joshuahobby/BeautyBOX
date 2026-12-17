import { CheckCircle2, CircleDashed, Clock, PauseCircle, XCircle } from "lucide-react";
import { MODERATION_LABEL, MODERATION_TONE } from "./labels";
import styles from "./Vendor.module.css";

const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;
const ICON = { NOT_REQUIRED: CircleDashed, PENDING_REVIEW: Clock, APPROVED: CheckCircle2, REJECTED: XCircle, SUSPENDED: PauseCircle } as const;

/** Where a product is in BeautyBOX review: an icon and words, never colour alone (spec 7.0). */
export function ProductStatePill({ state }: { state: string }) {
  const Icon = ICON[state as keyof typeof ICON] ?? CircleDashed;
  return (
    <span className={`${BADGE[MODERATION_TONE[state] ?? "plain"]} ${styles.pill}`}>
      <Icon size={16} aria-hidden="true" />
      {MODERATION_LABEL[state] ?? "Not known"}
    </span>
  );
}
