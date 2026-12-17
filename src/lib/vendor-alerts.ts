import { api, ApiError } from "@/lib/api-client";
import { announceSellerSignOut } from "./seller-draft";
import { endThisSession } from "./vendor-mfa-flow";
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

/**
 * What this browser shows now. It reads the permission; it never asks for it. "on" only when the
 * browser holds a subscription made with the current key AND the server confirms an active
 * enrolment of exactly that subscription for the signed-in member (POST /vendor/push/status), so a phone
 * moved to another member, a revoked enrolment or a replaced key reads "off" and offers the button.
 */
export async function vendorAlertsState(pushKey: string): Promise<VendorAlertsState> {
  if (!vendorAlertsSupported()) return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  if (Notification.permission !== "granted") return "off";
  const subscription = await (await sellerRegistration())?.pushManager.getSubscription();
  if (!subscription || !sameKey(subscription.options.applicationServerKey, decodeKey(pushKey))) return "off";
  const { enrolled } = await api<{ enrolled: boolean }>("/vendor/push/status", { method: "POST", body: { subscription: serialize(subscription) } });
  return enrolled ? "on" : "off";
}

/**
 * Turns seller alerts on for this browser. Call it only from the seller's tap on "Turn on shop
 * updates" (iOS requires the permission request inside that gesture). `pushKey` comes from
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

/**
 * Turns seller alerts off for this browser. The browser always unsubscribes, so no alert arrives here
 * again even when the server refuses the request (a suspended shop or an expired session gets 401 or
 * 403): the push service then answers the next send with 410 and the server stops the enrolment. A
 * refusal of that kind, or 404 (not enrolled for this member), still means "off". Any other error
 * (no connection, a server error) is thrown after unsubscribing, so the caller can say the server may
 * not know yet.
 */
export async function turnOffVendorAlerts(signal?: AbortSignal): Promise<VendorAlertsState> {
  if (!vendorAlertsSupported()) return "unsupported";
  const subscription = await (await sellerRegistration())?.pushManager.getSubscription();
  if (!subscription) return "off";
  let failure: unknown = null;
  try {
    // Only the outer deadline bounds this step: a slow lookup that outlasts the abort still unsubscribes the browser.
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const deletion = api("/vendor/push", { method: "DELETE", body: { endpoint: subscription.endpoint }, signal });
    if (signal) await Promise.race([deletion, new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }))]);
    else await deletion;
  } catch (error) {
    if (!(error instanceof ApiError && [401, 403, 404].includes(error.status))) failure = error;
  }
  await subscription.unsubscribe();
  if (failure) throw failure;
  return "off";
}

/** Give DELETE two seconds and leave a second for unsubscribe. Neither can hold up sign-out. */
export async function signOutSeller(auth: () => Parameters<typeof endThisSession>[0], scope: "global" | "local") {
  announceSellerSignOut();
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 2000);
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      turnOffVendorAlerts(controller.signal),
      new Promise<void>(resolve => { deadline = setTimeout(resolve, 3000); }),
    ]);
  } catch {
    // Push is best effort, even if the device refuses access to its registration.
  } finally {
    clearTimeout(abort);
    clearTimeout(deadline);
  }
  let ok = false;
  try {
    ({ ok } = await endThisSession(auth(), scope));
  } catch {
    // An unavailable client cannot confirm sign-out.
  }
  announceSellerSignOut(ok ? "done" : "failed");
  return ok;
}
