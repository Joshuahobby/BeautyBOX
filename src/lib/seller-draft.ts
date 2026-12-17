// A copy of the seller application on the seller's own device, so typing is not lost to a reload or
// a dropped connection before "Save and continue". It holds shop details only. It never holds a
// phone number, TIN, payout number, a person's name, a street address, a map pin, the agreement
// tick or any token: the list below is the whole of what is written. It is kept per seller, so a
// second seller on a shared phone never sees it, and every copy is removed at sign-out (announceSellerSignOut,
// which also tells every other open /sell screen to stop saving).
//
// The unfinished application is also saved to the server as the seller types (useSaveQueue in
// SellWizard); this copy is what survives being offline.

import { DAYS, type CustomHoursForm, type HoursChoice } from "./weekly-hours";
import type { Entity, PayoutMethod } from "./vendor-onboarding-form";

export type SellerDraft = {
  shopName: string;
  slug: string;
  slugTouched: boolean;
  bio: string;
  neighborhood: string;
  entityType: Entity | "";
  label: string;
  hoursChoice: HoursChoice | "";
  customHours: CustomHoursForm;
  payoutMethod: PayoutMethod;
};

export const SELLER_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const SELLER_DRAFT_PREFIX = "beautybox:sell-draft:";
export const draftKey = (sellerId: string) => `${SELLER_DRAFT_PREFIX}${sellerId}`;

const TEXT = ["shopName", "slug", "bio", "neighborhood", "label"] as const;
const CHOICES = {
  entityType: ["", "REGISTERED_BUSINESS", "INDIVIDUAL"],
  hoursChoice: ["", "MON_SAT", "EVERY_DAY", "CUSTOM"],
  payoutMethod: ["MTN_MOMO_RWA", "AIRTEL_RWA", "BANK_TRANSFER"],
} as const;

/** Only the listed fields are written, whatever else the object passed in holds. */
export function localDraftFields(values: SellerDraft): SellerDraft {
  return {
    shopName: values.shopName,
    slug: values.slug,
    slugTouched: values.slugTouched,
    bio: values.bio,
    neighborhood: values.neighborhood,
    entityType: values.entityType,
    label: values.label,
    hoursChoice: values.hoursChoice,
    customHours: values.customHours,
    payoutMethod: values.payoutMethod,
  };
}

/** `version` is the saved application's version the values were typed on top of. */
export function serializeDraft(values: SellerDraft, version: number, nowMs: number): string {
  return JSON.stringify({ version, savedAt: nowMs, values: localDraftFields(values) });
}

function isDraft(values: unknown): values is SellerDraft {
  if (!values || typeof values !== "object") return false;
  const item = values as Record<string, unknown>;
  const hours = item.customHours as Record<string, { open?: unknown; opens?: unknown; closes?: unknown } | undefined> | undefined;
  return (
    TEXT.every((key) => typeof item[key] === "string" && (item[key] as string).length <= 600) &&
    typeof item.slugTouched === "boolean" &&
    Object.entries(CHOICES).every(([key, allowed]) => (allowed as readonly unknown[]).includes(item[key])) &&
    !!hours &&
    DAYS.every((day) => typeof hours[day]?.open === "boolean" && typeof hours[day]?.opens === "string" && typeof hours[day]?.closes === "string")
  );
}

/**
 * The copy to put back, or null. It is used only while the saved application is still the one it
 * was typed on: once that moves on (a save here or on another screen), the saved one wins.
 */
export function restoreDraft(raw: string | null, version: number, nowMs: number): SellerDraft | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown; savedAt?: unknown; values?: unknown } | null;
    if (!parsed || parsed.version !== version || typeof parsed.savedAt !== "number") return null;
    if (nowMs - parsed.savedAt > SELLER_DRAFT_MAX_AGE_MS || !isDraft(parsed.values)) return null;
    return localDraftFields(parsed.values);
  } catch {
    return null;
  }
}

/** Remove the old seller's copy on account change and every copy on explicit sign-out. */
export function clearSellerDrafts(storage: Pick<Storage, "length" | "key" | "removeItem">, sellerId?: string): void {
  if (sellerId !== undefined) {
    storage.removeItem(draftKey(sellerId));
    return;
  }
  const keys: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(SELLER_DRAFT_PREFIX)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}

/** The browser's own storage, ignoring a refusal (private browsing): there is nothing to remove then. */
export function clearSellerDraftsHere(sellerId?: string): void {
  try {
    clearSellerDrafts(window.localStorage, sellerId);
  } catch {
    // Storage refused: no copy was kept.
  }
}

const SIGN_OUT_CHANNEL = "beautybox:seller-session";
const SIGN_OUT_KEY = "beautybox:seller-signed-out";

/** "starting": stop saving now. "done": the session has ended, so the page can be drawn again. */
export type SignOutPhase = "starting" | "done" | "failed";

/**
 * Signing out, in two steps. Before the session ends ("starting") every copy on this device is removed
 * and every other open /sell screen stops saving, so none of them writes its copy back or saves with
 * whatever account signs in next. Once it has ended ("done") they draw the page again. The message goes
 * by BroadcastChannel and, for browsers without it, by a storage event; nothing is left stored.
 */
export function announceSellerSignOut(phase: SignOutPhase = "starting"): void {
  if (phase === "starting") clearSellerDraftsHere();
  try {
    const channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
    channel.postMessage(phase);
    channel.close();
  } catch {
    // No BroadcastChannel here: the storage event below still reaches the other tabs.
  }
  try {
    window.localStorage.setItem(SIGN_OUT_KEY, `${phase}:${Date.now()}`);
    window.localStorage.removeItem(SIGN_OUT_KEY);
  } catch {
    // Storage refused: the BroadcastChannel message above is the only signal.
  }
}

/** Calls `listener` when another tab of this browser signs the seller out. Returns the unsubscribe. */
export function onSellerSignOut(listener: (phase: SignOutPhase) => void): () => void {
  const phaseOf = (value: unknown): SignOutPhase => (typeof value === "string" && value.startsWith("done") ? "done" : String(value).startsWith("failed") ? "failed" : "starting");
  let channel: BroadcastChannel | null = null;
  try {
    channel = new BroadcastChannel(SIGN_OUT_CHANNEL);
    channel.onmessage = (event) => listener(phaseOf(event.data));
  } catch {
    channel = null;
  }
  const storage = (event: StorageEvent) => {
    if (event.key === SIGN_OUT_KEY && event.newValue) listener(phaseOf(event.newValue));
  };
  if (typeof window !== "undefined") window.addEventListener("storage", storage);
  return () => {
    channel?.close();
    if (typeof window !== "undefined") window.removeEventListener("storage", storage);
  };
}
