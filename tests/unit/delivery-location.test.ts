import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  areaLocation,
  clearDeliveryLocation,
  DELIVERY_LOCATION_KEY,
  feeText,
  parseDeliveryLocation,
  readDeliveryLocation,
  roundPoint,
  subscribeDeliveryLocation,
  writeDeliveryLocation,
  type SavedDeliveryLocation,
} from "@/lib/delivery-location";
import { KIGALI_ZONE_STORAGE_KEY, zoneById } from "@/lib/kigali-zones";

// The saved delivery location (DR-093) is shared by the header picker, the homepage fee
// band, the product page and checkout. These tests run in Node, so a small window with
// localStorage stands in for the browser.

function fakeWindow() {
  const store = new Map<string, string>();
  const target = new EventTarget();
  return Object.assign(target, {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
    store,
  });
}

const kigaliHeights: SavedDeliveryLocation = {
  source: "place",
  label: "Kigali Heights",
  point: { lat: -1.953, lng: 30.0925 },
  status: "DELIVERABLE",
  feeRwf: 2000,
  bandLabel: "2-4 km",
};

describe("parseDeliveryLocation", () => {
  it("reads a checked place or current location", () => {
    expect(parseDeliveryLocation(JSON.stringify(kigaliHeights))).toEqual(
      kigaliHeights,
    );
    const current = {
      source: "current",
      label: "Current location",
      point: { lat: -1.9745, lng: 30.1042 },
      status: "UNCHECKED",
      feeRwf: null,
      bandLabel: null,
    };
    expect(parseDeliveryLocation(JSON.stringify(current))).toEqual(current);
  });

  it("rebuilds an area from the current area list", () => {
    const stale = { source: "area", areaId: "remera", label: "Old", feeRwf: 9 };
    expect(parseDeliveryLocation(JSON.stringify(stale))).toEqual(
      areaLocation(zoneById("remera")!),
    );
  });

  it("treats malformed, unknown or out-of-range values as unset", () => {
    expect(parseDeliveryLocation(null)).toBeNull();
    expect(parseDeliveryLocation("{not json")).toBeNull();
    expect(parseDeliveryLocation("[]")).toBeNull();
    expect(
      parseDeliveryLocation(
        JSON.stringify({ source: "area", areaId: "gisenyi" }),
      ),
    ).toBeNull();
    for (const broken of [
      { ...kigaliHeights, source: "gps" },
      { ...kigaliHeights, status: "OUTSIDE_COVERAGE" },
      { ...kigaliHeights, label: "  " },
      { ...kigaliHeights, point: { lat: 120, lng: 30 } },
      { ...kigaliHeights, point: { lat: "x", lng: 30 } },
    ]) {
      expect(parseDeliveryLocation(JSON.stringify(broken))).toBeNull();
    }
  });

  it("keeps a fee only for a deliverable location", () => {
    const review = { ...kigaliHeights, status: "STAFF_REVIEW" };
    expect(parseDeliveryLocation(JSON.stringify(review))).toMatchObject({
      status: "STAFF_REVIEW",
      feeRwf: null,
      bandLabel: null,
    });
    const negative = { ...kigaliHeights, feeRwf: -5 };
    expect(parseDeliveryLocation(JSON.stringify(negative))?.feeRwf).toBeNull();
  });

  it("rounds the pin to six decimals", () => {
    const precise = {
      ...kigaliHeights,
      point: { lat: -1.95300049, lng: 30.09250051 },
    };
    expect(parseDeliveryLocation(JSON.stringify(precise))?.point).toEqual({
      lat: -1.953,
      lng: 30.092501,
    });
    expect(roundPoint({ lat: 1.23456789, lng: -2.5 })).toEqual({
      lat: 1.234568,
      lng: -2.5,
    });
  });
});

describe("feeText", () => {
  it("words the fee for each status", () => {
    expect(feeText(kigaliHeights)).toBe("RWF 2,000");
    expect(
      feeText({ ...kigaliHeights, feeRwf: null, status: "UNCHECKED" }),
    ).toBe("fee shown at checkout");
    expect(
      feeText({ ...kigaliHeights, feeRwf: null, status: "STAFF_REVIEW" }),
    ).toBe("fee set by our team");
  });
});

describe("saved location store", () => {
  let win: ReturnType<typeof fakeWindow>;

  beforeEach(() => {
    win = fakeWindow();
    vi.stubGlobal("window", win);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("writes, reads back, forgets, and tells same-tab listeners", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeDeliveryLocation(onChange);
    writeDeliveryLocation(kigaliHeights);
    expect(readDeliveryLocation()).toEqual(kigaliHeights);
    clearDeliveryLocation();
    expect(readDeliveryLocation()).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(2);
    unsubscribe();
    writeDeliveryLocation(kigaliHeights);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("carries over the earlier area-only preference, then replaces it", () => {
    win.store.set(
      KIGALI_ZONE_STORAGE_KEY,
      JSON.stringify({ zoneId: "kacyiru", landmark: "Blue gate" }),
    );
    expect(readDeliveryLocation()).toEqual(areaLocation(zoneById("kacyiru")!));
    writeDeliveryLocation(kigaliHeights);
    expect(win.store.has(KIGALI_ZONE_STORAGE_KEY)).toBe(false);
    expect(win.store.has(DELIVERY_LOCATION_KEY)).toBe(true);
    // The landmark for one spot is not stored with another.
    expect(win.store.get(DELIVERY_LOCATION_KEY)).not.toContain("Blue gate");
  });

  it("follows changes made in another tab for its own keys only", () => {
    const onChange = vi.fn();
    const unsubscribe = subscribeDeliveryLocation(onChange);
    const storage = (key: string | null) => {
      const event = new Event("storage") as Event & { key: string | null };
      event.key = key;
      win.dispatchEvent(event);
    };
    storage("some_other_key");
    expect(onChange).not.toHaveBeenCalled();
    storage(DELIVERY_LOCATION_KEY);
    storage(KIGALI_ZONE_STORAGE_KEY);
    storage(null); // localStorage.clear() in another tab
    expect(onChange).toHaveBeenCalledTimes(3);
    unsubscribe();
  });

  it("still notifies when storage is blocked, and reads as unset", () => {
    win.localStorage.setItem = () => {
      throw new Error("QuotaExceededError");
    };
    const onChange = vi.fn();
    subscribeDeliveryLocation(onChange);
    expect(() => writeDeliveryLocation(kigaliHeights)).not.toThrow();
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(readDeliveryLocation()).toBeNull();
  });
});
