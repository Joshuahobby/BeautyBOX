import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-client";
import { DELIVERY_LOCATION_KEY } from "@/lib/delivery-location";
import { createIntentKey } from "@/lib/intent-key";
import { clearPrivate, clearPrivateAndLeave, forgetSignIn, markFits, markSignedIn, newSignIn, signedInHere } from "@/lib/shopper-device";
import { CODE_EXPIRED, codeProblem, forgetCode, keepCode, keepWait, markTried, savedCode, waitLeft } from "@/lib/shopper-codes";

// Phase 2 M4a: what a shopper leaves on a device, and what survives a reload. The browser is a small stand-in.

class Store {
  [name: string]: unknown;
  getItem = (key: string) => (Object.hasOwn(this, key) ? String(this[key]) : null);
  setItem = (key: string, value: string) => void (this[key] = value);
  removeItem = (key: string) => void delete this[key];
}
let page: EventTarget & { sessionStorage: Store; localStorage: Store };

beforeEach(() => {
  page = Object.assign(new EventTarget(), { sessionStorage: new Store(), localStorage: new Store() });
  vi.stubGlobal("window", page);
  vi.useFakeTimers({ now: new Date("2026-12-24T10:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
const kept = () => Object.keys(page.sessionStorage).filter((key) => typeof page.sessionStorage[key] === "string").sort();

describe("leaving an account", () => {
  const fill = () => {
    for (const key of ["bb_checkout_draft_v1:abc", "bb_code_login", "bb_code_wait_login", "bb_favorite_pending", "bb-neza-chat-v1", "bb_other", "tips"])
      page.sessionStorage.setItem(key, "x");
  };

  it("removes the private entries of this tab and nothing else", () => {
    fill();
    expect(clearPrivate()).toBe(true);
    expect(kept()).toEqual(["bb_other", "tips"]);
    expect(clearPrivate()).toBe(false);
  });

  it("removes again what a page still writes while it closes, once", () => {
    clearPrivateAndLeave();
    fill();
    page.dispatchEvent(new Event("pagehide"));
    expect(kept()).toEqual(["bb_other", "tips"]);
    fill();
    page.dispatchEvent(new Event("pagehide"));
    expect(kept()).toHaveLength(7);
  });

  it("forgets an exact place, and keeps an area name", () => {
    const place = { source: "current", label: "Current location", point: { lat: -1.95, lng: 30.1 }, status: "UNCHECKED", feeRwf: null, bandLabel: null };
    page.localStorage.setItem(DELIVERY_LOCATION_KEY, JSON.stringify(place));
    clearPrivateAndLeave();
    expect(page.localStorage.getItem(DELIVERY_LOCATION_KEY)).toBeNull();
    page.localStorage.setItem(DELIVERY_LOCATION_KEY, JSON.stringify({ source: "area", areaId: "remera" }));
    clearPrivateAndLeave();
    expect(page.localStorage.getItem(DELIVERY_LOCATION_KEY)).not.toBeNull();
  });
});

describe("the mark of a sign-in", () => {
  it("fits only the sign-in it was made for, and names nobody", () => {
    expect(markFits(true)).toBe(true);
    expect(markFits(false)).toBe(true);
    newSignIn();
    markSignedIn();
    expect(signedInHere()).toBe(true);
    expect(markFits(true)).toBe(true);
    // Nobody is signed in any more.
    expect(markFits(false)).toBe(false);
    // Somebody signed in again since.
    newSignIn();
    expect(markFits(true)).toBe(false);
    expect(JSON.stringify([{ ...page.sessionStorage }, { ...page.localStorage }])).not.toMatch(/@/);
  });

  it("leaves nothing in the browser after the sign-in, and a tab that slept still sees that it is over", () => {
    newSignIn();
    markSignedIn();
    forgetSignIn();
    expect({ ...page.localStorage }).not.toHaveProperty("bb_account_visit");
    expect(markFits(true)).toBe(false);
    // A sign-in that made no value of its own (Google) gets one with its first page.
    page.sessionStorage.removeItem("bb_account_here");
    markSignedIn();
    expect(page.localStorage.getItem("bb_account_visit")).toMatch(/^[0-9a-f-]{36}$/);
    expect(markFits(true)).toBe(true);
  });

  it("goes with the private entries, and is not one of them", () => {
    markSignedIn();
    expect(clearPrivate()).toBe(false);
    expect(signedInHere()).toBe(false);
    expect(kept()).toEqual([]);
  });
});

describe("a code that was sent", () => {
  it("remembers a try whose answer never came, and forgets it with an answer or a new code", () => {
    keepCode("claim", "code-1");
    markTried("claim", true);
    expect(savedCode("claim")).toEqual({ codeId: "code-1", expired: false, tried: true });
    markTried("claim", false);
    expect(savedCode("claim")!.tried).toBe(false);
    markTried("claim", true);
    keepCode("claim", "code-2");
    expect(savedCode("claim")).toEqual({ codeId: "code-2", expired: false, tried: false });
    forgetCode("claim");
    markTried("claim", true);
    expect(savedCode("claim")).toBeNull();
  });

  it("is kept by its id and end time only, for 10 minutes", () => {
    keepCode("claim", "code-1");
    expect(savedCode("claim")).toEqual({ codeId: "code-1", expired: false, tried: false });
    expect(Object.keys(JSON.parse(page.sessionStorage.getItem("bb_code_claim")!)).sort()).toEqual(["codeId", "expiresAt"]);
    vi.advanceTimersByTime(10 * 60_000);
    expect(savedCode("claim")).toEqual({ codeId: "code-1", expired: true, tried: false });
    forgetCode("claim");
    expect(savedCode("claim")).toBeNull();
    page.sessionStorage.setItem("bb_code_claim", "{broken");
    expect(savedCode("claim")).toBeNull();
  });

  it("says that it has expired only when that is so", () => {
    const refused = new ApiError(401, "UNAUTHORIZED", "The server's words.", [], null, "PROOF_REJECTED");
    keepCode("deletion", "code-1");
    expect(codeProblem("deletion", refused)).toBe("The server's words.");
    vi.advanceTimersByTime(10 * 60_000);
    expect(codeProblem("deletion", refused)).toBe(CODE_EXPIRED);
    expect(codeProblem("deletion", new ApiError(429, "RATE_LIMITED", "Wait."))).toBeNull();
    expect(codeProblem("deletion", new Error("x"))).toBeNull();
  });

  it("keeps the wait before the next one through a reload", () => {
    expect(waitLeft("login")).toBe(0);
    keepWait("login", 60);
    expect(waitLeft("login")).toBe(60);
    vi.advanceTimersByTime(15_500);
    expect(waitLeft("login")).toBe(45);
    vi.advanceTimersByTime(60_000);
    expect(waitLeft("login")).toBe(0);
  });
});

describe("one press, one change", () => {
  it("keeps the key until there is a definite answer", () => {
    const intent = createIntentKey();
    const first = intent.keyFor({ a: 1 });
    expect(intent.keyFor({ a: 1 })).toBe(first);
    for (const unsure of [new ApiError(0, "NETWORK", ""), new ApiError(502, "UNCERTAIN", ""), new ApiError(409, "IDEMPOTENCY_CONFLICT", ""), new Error("x")]) {
      intent.answered(unsure);
      expect(intent.keyFor({ a: 1 })).toBe(first);
    }
    expect(intent.keyFor({ a: 2 })).not.toBe(first);
    const second = intent.keyFor({ a: 2 });
    intent.answered(new ApiError(422, "VALIDATION_ERROR", ""));
    const third = intent.keyFor({ a: 2 });
    expect(third).not.toBe(second);
    intent.answered();
    expect(intent.keyFor({ a: 2 })).not.toBe(third);
  });
});
