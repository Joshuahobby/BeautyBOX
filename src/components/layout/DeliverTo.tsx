"use client";

import { useId } from "react";
import { useDeliveryPicker } from "@/components/delivery/DeliveryPicker";
import { feeText } from "@/lib/delivery-location";
import { useDeliveryLocation } from "@/lib/use-delivery-location";
import styles from "./Layout.module.css";

export const PinIcon = ({ size }: { size: number }) => (
  <svg
    aria-hidden="true"
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    <path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z" />
    <circle cx="12" cy="10" r="2.5" />
  </svg>
);

/**
 * The header's "Deliver to" control (DR-093). It opens the shared delivery location
 * picker and then shows the saved location: the pill (901 px and wider) shows its name,
 * the full-width phone row also shows its fee when the fee is known.
 */
export function DeliverTo({ variant }: { variant: "pill" | "row" }) {
  const location = useDeliveryLocation();
  const { openPicker, openedBy } = useDeliveryPicker();
  const id = useId();
  const expanded = openedBy === id;
  const name = location ? location.label : "Drop your pin";
  // The phone row is one line: it shows the fee only once it is a known amount, so a
  // longer note ("fee shown at checkout") never ends in an ellipsis. The picker, the
  // homepage band and checkout still give the full note.
  const hint = !location
    ? "to see the fee"
    : location.feeRwf !== null
      ? `· ${feeText(location)}`
      : null;

  if (variant === "pill") {
    return (
      <button
        type="button"
        className={styles.deliverTo + " " + styles.hideSm}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        onClick={(event) => openPicker(event.currentTarget, id)}
      >
        <PinIcon size={18} />
        <span className={styles.deliverText}>
          <span>Deliver to</span>
          <span>{name}</span>
        </span>
      </button>
    );
  }
  return (
    <button
      type="button"
      className={styles.deliverRow}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      onClick={(event) => openPicker(event.currentTarget, id)}
    >
      <PinIcon size={18} />
      <span className={styles.deliverLine}>
        Deliver to: <strong>{name}</strong>
        {hint ? (
          <>
            {" "}
            <span className={styles.deliverHint}>{hint}</span>
          </>
        ) : null}
      </span>
      <span aria-hidden="true">›</span>
    </button>
  );
}
