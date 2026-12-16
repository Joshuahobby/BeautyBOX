/// <reference lib="webworker" />
import {
  VENDOR_CACHE_PREFIX,
  VENDOR_SHELL_PREFIX,
  vendorOfflineHtml,
  vendorRequestKind,
  vendorSupportPhone,
} from "./vendor-policy";
import { handleVendorPush, openVendorPush } from "./vendor-worker-push";

// The seller app's service worker, served at /vendor/sw.js with scope /vendor. It is isolated from
// the shopper worker: its own cache prefix, no shopper storage, and no fetch cache for /vendor pages,
// /api/**, RSC payloads or /media/**. It keeps only its hashed offline screen and the public
// business phone, and nothing a shopper rollback does can unregister it.

declare const self: ServiceWorkerGlobalScope;
declare const __VENDOR_SHELL__: string;
const cacheName = VENDOR_CACHE_PREFIX + __VENDOR_SHELL__;
const shellPath = VENDOR_SHELL_PREFIX + __VENDOR_SHELL__;
const shellAssets = [shellPath + ".js", shellPath + ".css"];
// A synthetic entry in this worker's own cache, written from the online /vendor layout.
const contactKey = shellPath + ".contact";
const CONTACT_PATTERN = /^\/pwa\/vendor-offline-[0-9a-f]{16}\.contact$/;

const usable = (response: Response) =>
  response.status === 200 &&
  !response.redirected &&
  !response.headers.get("content-type")?.includes("text/html") &&
  !/private|no-store/i.test(response.headers.get("cache-control") ?? "");

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      for (const path of shellAssets) {
        const response = await fetch(path, { cache: "reload", redirect: "error" });
        if (!usable(response)) throw Error("Offline screen unavailable");
        await cache.put(path, response);
      }
      // Nothing here depends on the page version, so a new worker takes over at once.
      await self.skipWaiting();
    })(),
  );
});

async function savedPhone(cache: Cache, key: string) {
  const entry = await cache.match(key);
  if (!entry) return null;
  try {
    return vendorSupportPhone(((await entry.json()) as { phone?: unknown }).phone);
  } catch {
    return null;
  }
}

async function storePhone(cache: Cache, phone: string | null) {
  if (!phone) {
    await cache.delete(contactKey);
    return;
  }
  await cache.put(
    contactKey,
    new Response(JSON.stringify({ phone }), { headers: { "Content-Type": "application/json" } }),
  );
}

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(cacheName);
      // Only this worker's own older caches; the shopper app's caches are never touched.
      for (const name of await caches.keys()) {
        if (!name.startsWith(VENDOR_CACHE_PREFIX) || name === cacheName) continue;
        if (!(await cache.match(contactKey))) {
          const old = await caches.open(name);
          for (const request of await old.keys()) {
            const path = new URL(request.url).pathname;
            if (!CONTACT_PATTERN.test(path)) continue;
            const phone = await savedPhone(old, request.url);
            if (phone) await storePhone(cache, phone);
          }
        }
        await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const source = event.source;
  if (!source || !("url" in source) || new URL(source.url).origin !== self.location.origin) return;
  // Shopper messages such as BB_DISABLE are ignored: the seller app is never unregistered here.
  if (event.data?.type !== "BB_VENDOR_CONTACT") return;
  const phone = event.data.phone === null ? null : vendorSupportPhone(event.data.phone);
  if (event.data.phone !== null && !phone) return;
  event.waitUntil(caches.open(cacheName).then((cache) => storePhone(cache, phone)));
});

async function offline() {
  const phone = await caches
    .open(cacheName)
    .then((cache) => savedPhone(cache, contactKey))
    .catch(() => null);
  return new Response(vendorOfflineHtml(shellPath, phone), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET" || request.headers.has("authorization") || request.headers.has("range")) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const kind = vendorRequestKind(url, request.headers, request.mode);
  if (kind === "NAVIGATION") {
    // Network only: a seller page is never stored. No network means the offline screen.
    event.respondWith(fetch(request).catch(() => offline()));
    return;
  }
  if (kind === "SHELL_ASSET" && shellAssets.includes(url.pathname)) {
    event.respondWith(
      caches.open(cacheName).then(async (cache) => (await cache.match(url.pathname)) ?? fetch(request)),
    );
  }
  // NEVER_CACHE: the browser handles it as if there were no worker.
});

self.addEventListener("push", (event) => event.waitUntil(handleVendorPush(event, self)));
self.addEventListener("notificationclick", (event) => event.waitUntil(openVendorPush(event, self)));
