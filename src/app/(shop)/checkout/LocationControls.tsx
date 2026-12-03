"use client";

import { useState } from "react";
import { MapPin } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { TextField } from "@/components/ui/TextField";
import {
  KIGALI_ZONES,
  type KigaliZone,
  type KigaliZoneId,
} from "@/lib/kigali-zones";
import { manualPoint, mapEmbedUrl } from "@/lib/location-preview";
import type { Point } from "@/lib/types";
import { formatRwf } from "@/modules/shared/money";
import styles from "./checkout.module.css";

const PIN_POSITION_CLASS: Record<KigaliZoneId, string> = {
  cbd: styles.pinCbd!,
  kimihurura: styles.pinKimihurura!,
  kacyiru: styles.pinKacyiru!,
  nyarutarama: styles.pinNyarutarama!,
  remera: styles.pinRemera!,
  kicukiro: styles.pinKicukiro!,
};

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
        <h2 id="kigali-zone-picker-heading" className={styles.zoneSheetTitle}>
          Quick Kigali area picker
        </h2>
        <span className={styles.zoneDispatchTag}>
          From Silverback Mall · Kicukiro
        </span>
      </div>
      <p className="label-text muted">
        Tap a neighbourhood pin on the map or choose from the list below to
        place your pin without GPS, then confirm below for your exact quote.
      </p>

      <div
        className={styles.zoneMap}
        role="region"
        aria-label="Kigali neighbourhood map"
      >
        <svg
          className={styles.zoneMapSvg}
          viewBox="0 0 360 180"
          aria-hidden="true"
          focusable="false"
        >
          <ellipse
            cx="182"
            cy="92"
            rx="154"
            ry="74"
            fill="#F7EFEA"
            stroke="#D9C6BE"
            strokeWidth="1.5"
          />
          <path
            d="M44 102 Q132 76 198 88 T326 68"
            fill="none"
            stroke="#DFCdc5"
            strokeWidth="2.5"
          />
          <path
            d="M168 22 Q184 86 212 158"
            fill="none"
            stroke="#DFCDC5"
            strokeWidth="2"
            strokeDasharray="4 4"
          />
          <circle
            cx="218"
            cy="132"
            r="6"
            fill="#3D0F25"
            stroke="#FFFFFF"
            strokeWidth="2"
          />
        </svg>

        {KIGALI_ZONES.map((zone) => {
          const active = selectedZoneId === zone.id;
          return (
            <button
              key={zone.id}
              type="button"
              className={
                styles.zoneMapPin +
                " " +
                PIN_POSITION_CLASS[zone.id] +
                (active ? " " + styles.zoneMapPinActive : "")
              }
              aria-pressed={active}
              aria-label={`Map pin: ${zone.name} · Band ${zone.bandLabel} · ${formatRwf(zone.bandFeeRwf)}`}
              onClick={() => onSelectZone(zone)}
            >
              <span className={styles.zoneMapPinDot} aria-hidden="true">
                <MapPin size={15} aria-hidden="true" />
              </span>
            </button>
          );
        })}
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

export function ManualLocation({ onPick }: { onPick: (point: Point) => void }) {
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [error, setError] = useState(false);
  return (
    <details className={styles.manualLocation}>
      <summary>Enter a location manually</summary>
      <div className="stack-4">
        <p className="label-text">
          Paste coordinates from your map or delivery contact. This also works
          without location permission or place search.
        </p>
        <TextField
          id="manual-latitude"
          label="Latitude"
          inputMode="decimal"
          maxLength={32}
          value={lat}
          onChange={(e) => {
            setLat(e.target.value);
            if (error) setError(false);
          }}
          help="Use decimal degrees, for example -1.968846."
        />
        <TextField
          id="manual-longitude"
          label="Longitude"
          inputMode="decimal"
          maxLength={32}
          value={lng}
          onChange={(e) => {
            setLng(e.target.value);
            if (error) setError(false);
          }}
          help="For example 30.102513."
        />
        {error ? (
          <p role="alert" className="label-text u-danger">
            Enter a latitude from -90 to 90 and a longitude from -180 to 180.
          </p>
        ) : null}
        <Button
          variant="secondary"
          onClick={() => {
            const point = manualPoint(lat, lng);
            setError(!point);
            if (point) onPick(point);
          }}
        >
          Use these coordinates
        </Button>
        <p className="label-text muted">
          You will still confirm the pin and review the delivery fee before
          paying.
        </p>
      </div>
    </details>
  );
}

export function StreetMapPreview({
  point,
  browserKey,
}: {
  point: Point | null;
  browserKey?: string;
}) {
  const [shown, setShown] = useState(false);
  const url = mapEmbedUrl(point, browserKey);
  if (!url) return null;
  return (
    <div className="stack-3">
      <Button
        variant="secondary"
        onClick={() => setShown((value) => !value)}
        aria-expanded={shown}
        aria-controls="street-map-preview"
      >
        {shown ? "Hide street map" : "Show street map"}
      </Button>
      <div id="street-map-preview" className="stack-2" hidden={!shown}>
        {shown ? (
          <>
            <iframe
              className={styles.streetMap}
              src={url}
              title="Delivery location on Google Maps"
              loading="lazy"
              referrerPolicy="strict-origin-when-cross-origin"
              allowFullScreen
            />
            <p className="label-text muted">
              Moving this preview does not move your delivery pin. Use the pin
              controls to adjust the delivery location.
            </p>
          </>
        ) : null}
      </div>
    </div>
  );
}
