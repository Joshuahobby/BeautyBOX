"use client";

import { useMemo, useSyncExternalStore } from "react";
import {
  parseDeliveryLocation,
  readDeliveryLocationRaw,
  subscribeDeliveryLocation,
  type SavedDeliveryLocation,
} from "@/lib/delivery-location";

const serverSnapshot = () => null;

/**
 * The shopper's saved delivery location (DR-093), shared by the header, the homepage fee
 * band, the product page and checkout. The server and the first client render see
 * "unset", so hydration matches; the saved location appears right after, and every
 * reader updates when any of them saves.
 */
export function useDeliveryLocation(): SavedDeliveryLocation | null {
  const raw = useSyncExternalStore(
    subscribeDeliveryLocation,
    readDeliveryLocationRaw,
    serverSnapshot,
  );
  return useMemo(() => parseDeliveryLocation(raw), [raw]);
}
