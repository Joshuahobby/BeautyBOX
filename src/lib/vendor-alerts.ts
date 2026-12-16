import { api, ApiError } from "@/lib/api-client";
import { VENDOR_SCOPE } from "@/pwa/vendor-policy";

// Seller alerts on this browser (Phase 2 M2b). Browser-only. It uses the seller worker's own
// registration (scope /vendor), never the shopper's, and the seller's own endpoints
// (POST/DELETE /api/v1/vendor/push). Notification permission is asked only inside
// turnOnVendorAlerts, which must run from the seller's tap: never on page load.

export type VendorAlertsState = "unsupported" | "blocked" | "off" | "on";

export function vendorAlertsSupported(): boolean {
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

/** The seller worker's registration, or null. A registration for any other scope is ignored. */
async function sellerRegistration(): Promise<ServiceWorkerRegistration | null> {
  const registration = await navigator.serviceWorker.getRegistration(VENDOR_SCOPE);
  if (!registration || new URL(registration.scope).pathname !== VENDOR_SCOPE) return null;
  return registration;
}

/** Waits up to 10 seconds for the seller worker to be active (it may still be installing on a first visit). */
async function activeSellerRegistration(): Promise<ServiceWorkerRegistration | null> {
  const registration = await sellerRegistration();
  if (!registration || registration.active) return registration;
  const worker = registration.installing ?? registration.waiting;
  if (!worker) return null;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    worker.addEventListener("statechange", () => {
      if (worker.state === "activated" || worker.state === "redundant") {
        clearTimeout(timer);
        resolve();
      }
    });
  });
  return registration.active ? registration : null;
}

const decodeKey = (key: string) => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

function sameKey(current: ArrayBuffer | null, key: Uint8Array) {
  if (!current) return false;
  const bytes = new Uint8Array(current);
  return bytes.length === key.length && bytes.every((byte, i) => byte === key[i]);
}

function serialize(subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  return { endpoint, keys };
}

/** What this browser shows now. It reads the permission; it never asks for it. */
export async function vendorAlertsState(): Promise<VendorAlertsState> {
  if (!vendorAlertsSupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const subscription = await (await sellerRegistration())?.pushManager.getSubscription();
  return subscription ? "on" : "off";
}

/**
 * Turns seller alerts on for this browser. Call it only from the seller's tap on "Turn on order
 * alerts" (iOS requires the permission request inside that gesture). `pushKey` comes from
 * GET /api/v1/vendor/app (or vendorAppConfig() on the server) and is null while seller push is off.
 * Throws ApiError or Error when the alerts could not be turned on.
 */
export async function turnOnVendorAlerts(pushKey: string): Promise<VendorAlertsState> {
  if (!vendorAlertsSupported()) return "unsupported";
  const permission = await Notification.requestPermission();
  if (permission !== "granted") return permission === "denied" ? "blocked" : "off";
  const registration = await activeSellerRegistration();
  if (!registration) throw new Error("The seller app is not ready yet.");
  const key = decodeKey(pushKey);
  let subscription = await registration.pushManager.getSubscription();
  // A subscription made with another key (the keys were replaced) cannot receive: start again.
  if (subscription && !sameKey(subscription.options.applicationServerKey, key)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api("/vendor/push", { method: "POST", body: { subscription: serialize(subscription) } });
  return "on";
}

/** Turns seller alerts off for this browser: the server forgets it first, then the browser. */
export async function turnOffVendorAlerts(): Promise<VendorAlertsState> {
  if (!vendorAlertsSupported()) return "unsupported";
  const subscription = await (await sellerRegistration())?.pushManager.getSubscription();
  if (!subscription) return "off";
  try {
    await api("/vendor/push", { method: "DELETE", body: { endpoint: subscription.endpoint } });
  } catch (error) {
    // Not enrolled for this member (already off, or moved to another member): still drop it here.
    if (!(error instanceof ApiError && error.status === 404)) throw error;
  }
  await subscription.unsubscribe();
  return "off";
}
