import {
  KIGALI_ZONE_STORAGE_KEY,
  zoneById,
  type KigaliZone,
  type KigaliZoneId,
} from "@/lib/kigali-zones";
import type { Point } from "@/lib/types";
import { formatRwf } from "@/modules/shared/money";

// The shopper's saved delivery location (DR-093), shared by the header "Deliver to"
// picker, the homepage fee band, the product page and checkout. It lives only in this
// browser, is set only by the shopper's own action, and can be forgotten from the picker.
// The fee is the last answer from the location check or a checkout quote; checkout
// always quotes the confirmed pin again before payment.

export const DELIVERY_LOCATION_KEY = "bb_delivery_location_v1";

/** Same-tab change signal: the `storage` event only fires in other tabs. */
const CHANGE_EVENT = "bb:delivery-location";

export type DeliveryLocationSource = "area" | "current" | "place";

/** UNCHECKED: saved while the check could not be reached; checkout confirms it. */
export type DeliveryLocationStatus =
  "DELIVERABLE" | "STAFF_REVIEW" | "UNCHECKED";

export type SavedDeliveryLocation = {
  source: DeliveryLocationSource;
  /** Area name, "Current location" or the place's name, as shown in the header. */
  label: string;
  point: Point;
  /** The Kigali area, when the shopper picked one. */
  areaId?: KigaliZoneId;
  status: DeliveryLocationStatus;
  feeRwf: number | null;
  bandLabel: string | null;
};

export const CURRENT_LOCATION_LABEL = "Current location";

const SOURCES: DeliveryLocationSource[] = ["area", "current", "place"];
const STATUSES: DeliveryLocationStatus[] = [
  "DELIVERABLE",
  "STAFF_REVIEW",
  "UNCHECKED",
];

export function roundPoint(point: Point): Point {
  return {
    lat: Math.round(point.lat * 1e6) / 1e6,
    lng: Math.round(point.lng * 1e6) / 1e6,
  };
}

export function samePoint(
  a: Point | null | undefined,
  b: Point | null | undefined,
) {
  if (!a || !b) return false;
  return Math.abs(a.lat - b.lat) < 1e-7 && Math.abs(a.lng - b.lng) < 1e-7;
}

/** A Kigali area as a saved location; areas are inside coverage with a known band. */
export function areaLocation(zone: KigaliZone): SavedDeliveryLocation {
  return {
    source: "area",
    label: zone.name,
    point: zone.point,
    areaId: zone.id,
    status: "DELIVERABLE",
    feeRwf: zone.bandFeeRwf,
    bandLabel: zone.bandLabel,
  };
}

const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max;

function validPoint(value: unknown): Point | null {
  if (!value || typeof value !== "object") return null;
  const { lat, lng } = value as { lat?: unknown; lng?: unknown };
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return roundPoint({ lat, lng });
}

/** Parses a stored value; anything malformed reads as unset. */
export function parseDeliveryLocation(
  raw: string | null,
): SavedDeliveryLocation | null {
  if (!raw) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  if (value.source === "area") {
    // Areas always come from the current area list, so names and fees stay current.
    const zone = zoneById(
      typeof value.areaId === "string" ? value.areaId : null,
    );
    return zone ? areaLocation(zone) : null;
  }
  const point = validPoint(value.point);
  if (
    !point ||
    !SOURCES.includes(value.source as DeliveryLocationSource) ||
    !isText(value.label, 120) ||
    !STATUSES.includes(value.status as DeliveryLocationStatus)
  )
    return null;
  const status = value.status as DeliveryLocationStatus;
  const fee =
    status === "DELIVERABLE" &&
    typeof value.feeRwf === "number" &&
    Number.isSafeInteger(value.feeRwf) &&
    value.feeRwf >= 0
      ? value.feeRwf
      : null;
  return {
    source: value.source as DeliveryLocationSource,
    label: value.label.trim(),
    point,
    status,
    feeRwf: fee,
    bandLabel:
      fee !== null && isText(value.bandLabel, 40) ? value.bandLabel : null,
  };
}

/** The previous area-only preference ({zoneId, landmark}); only the area carries over. */
function legacyAreaRaw(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const old = JSON.parse(raw) as { zoneId?: unknown };
    const zone = zoneById(typeof old.zoneId === "string" ? old.zoneId : null);
    if (!zone) return null;
    return JSON.stringify({ source: "area", areaId: zone.id });
  } catch {
    return null;
  }
}

/** The raw stored string. A string snapshot keeps `useSyncExternalStore` stable. */
export function readDeliveryLocationRaw(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const storage = window.localStorage;
    return (
      storage.getItem(DELIVERY_LOCATION_KEY) ??
      legacyAreaRaw(storage.getItem(KIGALI_ZONE_STORAGE_KEY))
    );
  } catch {
    return null;
  }
}

export function readDeliveryLocation(): SavedDeliveryLocation | null {
  return parseDeliveryLocation(readDeliveryLocationRaw());
}

function store(update: (storage: Storage) => void) {
  if (typeof window === "undefined") return;
  try {
    update(window.localStorage);
  } catch {
    // Ignore storage quota or private-mode errors; the page still updates this visit.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** Saves the location and tells every reader in this tab. */
export function writeDeliveryLocation(location: SavedDeliveryLocation): void {
  store((storage) => {
    storage.setItem(DELIVERY_LOCATION_KEY, JSON.stringify(location));
    storage.removeItem(KIGALI_ZONE_STORAGE_KEY);
  });
}

/** Forgets the saved location (shared devices). */
export function clearDeliveryLocation(): void {
  store((storage) => {
    storage.removeItem(DELIVERY_LOCATION_KEY);
    storage.removeItem(KIGALI_ZONE_STORAGE_KEY);
  });
}

/** Calls `onChange` when the saved location changes in this tab or another one. */
export function subscribeDeliveryLocation(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (
      event.key === null ||
      event.key === DELIVERY_LOCATION_KEY ||
      event.key === KIGALI_ZONE_STORAGE_KEY
    )
      onChange();
  };
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

/** Short fee wording for the header row, the fee band and the product page. */
export function feeText(location: SavedDeliveryLocation): string {
  if (location.status === "STAFF_REVIEW") return "fee set by our team";
  if (location.feeRwf === null) return "fee shown at checkout";
  return formatRwf(location.feeRwf);
}
