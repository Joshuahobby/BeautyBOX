"use client";

import {
  KIGALI_ZONES,
  type KigaliZone,
  type KigaliZoneId,
} from "@/lib/kigali-zones";
import { messages } from "@/messages";
import { formatRwf } from "@/modules/shared/money";
import styles from "./checkout.module.css";

export function DeliveryZonePicker({
  selectedZoneId,
  onSelectZone,
}: {
  selectedZoneId: KigaliZoneId | null;
  onSelectZone: (zone: KigaliZone) => void;
}) {
  return (
    <section
      className={styles.zoneSheet}
      aria-labelledby="kigali-zone-picker-heading"
    >
      <div className={styles.zoneSheetHead}>
        <h3 id="kigali-zone-picker-heading" className={styles.zoneSheetTitle}>
          {messages.checkout.zonesHeading}
        </h3>
        <span className={styles.zoneDispatchTag}>
          From Silverback Mall · Kicukiro
        </span>
      </div>

      <div
        className={styles.zoneChipList}
        role="group"
        aria-label="Kigali delivery areas"
      >
        {KIGALI_ZONES.map((zone) => {
          const active = selectedZoneId === zone.id;
          return (
            <button
              key={zone.id}
              type="button"
              aria-pressed={active}
              className={
                styles.zoneChipBtn +
                (active ? " " + styles.zoneChipBtnActive : "")
              }
              onClick={() => onSelectZone(zone)}
            >
              <span>{zone.name}</span>
              <span className={styles.zoneChipFee}>
                · {formatRwf(zone.bandFeeRwf)}
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
