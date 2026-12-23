import { AlertTriangle, CheckCircle2, Circle, Lock, XCircle } from "lucide-react";
import type { ReactNode } from "react";
import type { PillTone } from "./marketplace-labels";
import styles from "./Marketplace.module.css";

const ICON = { ok: CheckCircle2, warn: AlertTriangle, danger: XCircle, plain: Circle, locked: Lock } as const;
const TONE = { ok: styles.pillOk, warn: styles.pillWarn, danger: styles.pillDanger, plain: "" } as const;

/** A status with an icon and words: its meaning never rests on colour alone (spec §7.0). */
export function StatusPill({ tone = "plain", icon, children }: { tone?: PillTone; icon?: "locked"; children: ReactNode }) {
  const Icon = ICON[icon ?? tone];
  return (
    <span className={`${styles.pill} ${TONE[tone]}`}>
      <Icon size={14} strokeWidth={2.25} aria-hidden="true" />
      {children}
    </span>
  );
}
