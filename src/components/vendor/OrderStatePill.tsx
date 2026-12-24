import { Ban, Bike, CheckCircle2, CircleDashed, Clock, Hourglass, PackageCheck, PackageOpen, PauseCircle, ShieldCheck, ThumbsUp, Truck, XCircle, type LucideIcon } from "lucide-react";
import { ORDER_STATE_TONE, orderStateLabel, STOP_STATE_TONE, stopStateLabel } from "./order-labels";
import { MONEY_COPY, PAYOUT_STATE_TONE, payoutStateLabel } from "./money-labels";
import { STATEMENT_COPY } from "@/modules/ledger/statement-wording";
import styles from "./Vendor.module.css";

// Status pills for the seller's orders, pickups, payouts and statements: an icon and words, never colour alone (spec 7.0).

type Tone = "ok" | "warn" | "danger" | "plain";
const BADGE = { ok: styles.badgeOk, warn: styles.badgeWarn, danger: styles.badgeDanger, plain: styles.badge } as const;

function Pill({ icon: Icon, tone, children }: { icon: LucideIcon; tone: Tone; children: string }) {
  return (
    <span className={`${BADGE[tone]} ${styles.pill}`}>
      <Icon size={16} aria-hidden="true" />
      {children}
    </span>
  );
}

const ORDER_ICON: Record<string, LucideIcon> = {
  PAID_PENDING_ACCEPT: Hourglass,
  ACCEPTED: ThumbsUp,
  READY_FOR_PICKUP: PackageCheck,
  PICKED_UP: Bike,
  IN_TRANSIT: Truck,
  DELIVERED: CheckCircle2,
  CANCELLED_BEFORE_PICKUP: XCircle,
  ON_HOLD: PauseCircle,
};

/** Where one of the shop's orders stands. */
export function OrderStatePill({ state }: { state: string }) {
  return <Pill icon={ORDER_ICON[state] ?? CircleDashed} tone={ORDER_STATE_TONE[state] ?? "plain"}>{orderStateLabel(state)}</Pill>;
}

const STOP_ICON: Record<string, LucideIcon> = { PENDING_PACK: PackageOpen, READY_FOR_PICKUP: PackageCheck, COLLECTED: CheckCircle2, CANCELLED: Ban };

/** The rider's pickup at the shop; `null` while no rider trip is planned. */
export function PickupStatePill({ state }: { state: string | null }) {
  const key = state ?? "";
  return <Pill icon={STOP_ICON[key] ?? CircleDashed} tone={STOP_STATE_TONE[key] ?? "plain"}>{stopStateLabel(state)}</Pill>;
}

const PAYOUT_ICON: Record<string, LucideIcon> = { DRAFT: CircleDashed, PROCESSING: Clock, PAID: CheckCircle2, FAILED: XCircle, NEEDS_REVIEW: Hourglass, CANCELLED: Ban };

/** Where a payout to the shop stands. */
export function PayoutStatePill({ state }: { state: string }) {
  return <Pill icon={PAYOUT_ICON[state] ?? CircleDashed} tone={PAYOUT_STATE_TONE[state] ?? "plain"}>{payoutStateLabel(state)}</Pill>;
}

/** Whether BeautyBOX has checked the shop's payout account. */
export function PayoutAccountPill({ verified }: { verified: boolean }) {
  return <Pill icon={verified ? ShieldCheck : Clock} tone={verified ? "ok" : "warn"}>{verified ? MONEY_COPY.verified : MONEY_COPY.unverified}</Pill>;
}

/** The running month's statement, which is still changing. */
export function StatementOpenPill() {
  return <Pill icon={Clock} tone="plain">{STATEMENT_COPY.open}</Pill>;
}
