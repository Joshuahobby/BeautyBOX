import {
  bandForDistanceKm,
  DISPATCH_POINT,
  haversineMetres,
} from "@/modules/delivery/bands";
import type { Point } from "@/lib/types";

export const KIGALI_ZONE_STORAGE_KEY = "bb_kigali_zone_v1";

export type KigaliZoneId =
  | "kicukiro"
  | "remera"
  | "kimihurura"
  | "nyarutarama"
  | "kacyiru"
  | "cbd";

export type KigaliZone = {
  id: KigaliZoneId;
  name: string;
  shortCode: string;
  sectorHint: string;
  point: Point;
  bandLabel: string;
  bandFeeRwf: number;
};

type RawZone = {
  id: KigaliZoneId;
  name: string;
  shortCode: string;
  sectorHint: string;
  point: Point;
};

// Public neighbourhood reference points inside City of Kigali coverage (DR-050).
// Fees are derived from the real straight-line distance bands from Silverback Mall
// (DR-076); checkout always confirms the authoritative server quote before payment.
const RAW_ZONES: RawZone[] = [
  {
    id: "kicukiro",
    name: "Kicukiro",
    shortCode: "Kic",
    sectorHint: "Near Silverback Mall · KK 15 Rd",
    point: { lat: -1.9745, lng: 30.1042 },
  },
  {
    id: "remera",
    name: "Remera",
    shortCode: "Rem",
    sectorHint: "Gishushu & Amahoro area",
    point: { lat: -1.9565, lng: 30.1115 },
  },
  {
    id: "kimihurura",
    name: "Kimihurura",
    shortCode: "Kim",
    sectorHint: "Convention Centre & KG 28 Ave",
    point: { lat: -1.9545, lng: 30.0865 },
  },
  {
    id: "nyarutarama",
    name: "Nyarutarama",
    shortCode: "Nya",
    sectorHint: "KG 9 Ave & Golf course area",
    point: { lat: -1.941, lng: 30.1015 },
  },
  {
    id: "kacyiru",
    name: "Kacyiru",
    shortCode: "Kac",
    sectorHint: "KG 7 Ave & Boulevard de l'Umuganda",
    point: { lat: -1.9395, lng: 30.0795 },
  },
  {
    id: "cbd",
    name: "Kigali CBD",
    shortCode: "CBD",
    sectorHint: "City Centre & Kiyovu · KN 3 Ave",
    point: { lat: -1.9536, lng: 30.0606 },
  },
];

export const KIGALI_ZONES: KigaliZone[] = RAW_ZONES.map((z) => {
  const km = haversineMetres(DISPATCH_POINT, z.point) / 1000;
  const resolved = bandForDistanceKm(km);
  return {
    ...z,
    bandLabel: resolved?.band.label ?? "0-2 km",
    bandFeeRwf: resolved?.feeRwf ?? 1500,
  };
});

export type SavedZonePreference = {
  zoneId: KigaliZoneId;
  landmark?: string;
};

export function readSavedZone(): SavedZonePreference | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(KIGALI_ZONE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { zoneId?: unknown; landmark?: unknown };
    const found = KIGALI_ZONES.find((z) => z.id === parsed.zoneId);
    if (!found) return null;
    return {
      zoneId: found.id,
      landmark: typeof parsed.landmark === "string" ? parsed.landmark : undefined,
    };
  } catch {
    return null;
  }
}

export function writeSavedZone(pref: SavedZonePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(KIGALI_ZONE_STORAGE_KEY, JSON.stringify(pref));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}
