/// <reference lib="webworker" />
import { CacheFirst } from "serwist";
import { publicCatalog, publicShopCatalog, shopListing } from "./catalog";
import {
  basket,
  clearDownloads,
  removeListing,
  savedImage,
  saveImage,
  store,
} from "./storage";
import { syncBasket } from "./sync";
import { publicPhoto, shareable, staticAsset, storefront } from "./policy";
import { mobileFlags, hasMobile, type MobileConfig } from "./config";
import { handlePush, openAlert } from "./worker-push";

declare const self: ServiceWorkerGlobalScope;
declare const __SHELL__: string;
const shellName = "bb-public-" + __SHELL__;
const shellPath = "/pwa/offline-" + __SHELL__;
const shellAssets = [
  shellPath + ".js",
  shellPath + ".css",
  "/pwa/icon-192.png",
];
const assets = new CacheFirst({
  cacheName: shellName,
  plugins: [
    {
      cacheWillUpdate: async ({ response }) =>
        shareable(response) &&
        !response.headers.get("content-type")?.includes("text/html")
          ? response
          : null,
    },
  ],
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(shellName);
      for (const path of shellAssets) {
        const result = await fetch(path, {
          cache: "reload",
          redirect: "error",
        });
        if (
          !shareable(result) ||
          result.headers.get("content-type")?.includes("text/html")
        )
          throw Error("Shell unavailable");
        await cache.put(path, result);
      }
    })(),
  );
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys())
        if (key.startsWith("bb-public-") && key !== shellName)
          await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

const policy = async () => (await store()).get("policy", "shop");
async function currentPolicy() {
  const response = await fetch("/api/v1/mobile-app", {
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) {
    if ([401, 403].includes(response.status)) await disable();
    throw Error("Settings unavailable");
  }
  const config = (await response.json()) as MobileConfig;
  if (!hasMobile(config)) {
    await disable();
    return config;
  }
  const last = await policy();
  const next = {
    ...mobileFlags(config),
    mediaBase: config.mediaBase,
    lang: last?.lang ?? "en",
  };
  await (await store()).put("policy", next, "shop");
  if (last?.pwaBrowse && !next.pwaBrowse) await clearDownloads();
  return next;
}
let disabled = false;
async function disable() {
  disabled = true;
  await Promise.allSettled([
    (async () => {
      const db = await store();
      await db.delete("policy", "shop");
      await clearDownloads();
      const saved = await basket();
      if (!saved?.edits.length) await db.delete("basket", "current");
    })(),
    (async () => {
      for (const name of await caches.keys())
        if (name.startsWith("bb-public-")) await caches.delete(name);
    })(),
    self.registration.unregister(),
  ]);
}

// A WindowClient URL can still describe the document that originally loaded,
// even after an App Router transition to checkout. Ask the actual page too.
function allowsUpdate(client: WindowClient) {
  return new Promise<boolean>((resolve) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => complete(false), 2500);
    function complete(safe: boolean) {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(safe);
    }
    channel.port1.onmessage = ({ data }) => complete(data?.safe === true);
    client.postMessage({ type: "BB_UPDATE_CHECK" }, [channel.port2]);
  });
}

self.addEventListener("message", (event) => {
  if (
    !event.source ||
    !("url" in event.source) ||
    new URL(event.source.url).origin !== self.location.origin
  )
    return;
  if (event.data?.type === "BB_DISABLE") event.waitUntil(disable());
  if (
    !disabled &&
    event.data?.type === "BB_VIEWED_PHOTO" &&
    typeof event.data.url === "string"
  ) {
    event.waitUntil(
      (async () => {
        const url = new URL(event.data.url);
        const flags = await policy();
        if (
          !flags?.pwaBrowse ||
          !publicPhoto(url, self.location.origin, flags.mediaBase) ||
          (await savedImage(url.href))
        )
          return;
        await refreshImage(url);
      })().catch(() => {}),
    );
  }
  if (event.data?.type === "BB_UPDATE")
    event.waitUntil(
      (async () => {
        const clients = await self.clients.matchAll({
          type: "window",
          includeUncontrolled: true,
        });
        const blocked =
          clients.length !== 1 ||
          clients.some((c) =>
            /^\/(checkout|payment)(\/|$)/.test(new URL(c.url).pathname),
          ) ||
          (await basket())?.edits.length ||
          !(await allowsUpdate(clients[0]!));
        event.ports[0]?.postMessage({ blocked: Boolean(blocked) });
        if (!blocked) await self.skipWaiting();
      })(),
    );
});

function offline(lang: string) {
  return new Response(
    `<!doctype html><html lang="${lang === "fr" ? "fr" : "en"}"><head><meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#FCF6F1"><title>BeautyBOX</title>
  <link rel="stylesheet" href="${shellPath}.css"><script defer src="${shellPath}.js"></script>
  </head><body><main></main></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy":
          "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

async function navigate(request: Request, url: URL) {
  try {
    const response = await fetch(request);
    if (
      [401, 403].includes(response.status) ||
      response.headers.get("X-BeautyBOX-Access") === "locked"
    )
      await disable().catch(() => {});
    if (
      (response.status === 404 || response.status === 410) &&
      url.pathname.startsWith("/products/")
    )
      await removeListing(url.pathname.slice(10)).catch(() => {});
    // A shop page that is gone ("/shops/" is 7 characters): its saved copies go too, and never
    // a product that happens to have the same slug.
    if (
      (response.status === 404 || response.status === 410) &&
      url.pathname.startsWith("/shops/")
    )
      await removeListing(shopListing(url.pathname.slice(7))).catch(() => {});
    return response;
  } catch (error) {
    const flags = await policy();
    if (!flags || (!flags.pwaBrowse && !flags.pwaCart)) throw error;
    return offline(flags.lang);
  }
}

// Opaque responses cannot be inspected or budgeted. Retain only public, readable images.
async function imageResponse(request: Request, url: URL, event: FetchEvent) {
  const flags = await policy().catch(() => null);
  if (
    !flags?.pwaBrowse ||
    !publicPhoto(url, self.location.origin, flags.mediaBase)
  )
    return fetch(request);
  const cached = await savedImage(url.href).catch(() => null);
  const refresh = refreshImage(url);
  if (cached) {
    event.waitUntil(refresh.catch(() => {}));
    return new Response(cached);
  }
  return refresh.catch(() => fetch(request));
}

async function refreshImage(url: URL) {
  const response = await fetch(url.href, {
    credentials: "omit",
    mode: "cors",
    redirect: "error",
  });
  if (
    shareable(response) &&
    /^image\/(webp|avif|jpeg|png)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    const data = await response.clone().blob();
    if ((await policy())?.pwaBrowse)
      await saveImage(url.href, data).catch(() => {});
  } else if (!response.ok && response.status < 500)
    await (await store()).delete("images", url.href);
  return response;
}

self.addEventListener("fetch", (event) => {
  if (disabled) return;
  const request = event.request;
  if (
    request.method !== "GET" ||
    request.headers.has("authorization") ||
    request.headers.has("range")
  )
    return;
  const url = new URL(request.url);
  const same = url.origin === self.location.origin;
  if (
    same &&
    /^\/api\/v1\/catalog\/products(?:\/[\w-]+)?$/.test(url.pathname) &&
    !request.headers.has("rsc")
  ) {
    event.respondWith(publicCatalog(request, url));
    return;
  }
  if (
    same &&
    /^\/api\/v1\/shops(?:\/[\w-]+)?$/.test(url.pathname) &&
    !request.headers.has("rsc")
  ) {
    event.respondWith(publicShopCatalog(request, url));
    return;
  }
  if (same && request.mode === "navigate" && storefront(url.pathname)) {
    event.respondWith(navigate(request, url));
    return;
  }
  if (same && shellAssets.includes(url.pathname) && !url.search) {
    event.respondWith(
      caches
        .open(shellName)
        .then(async (cache) => (await cache.match(request)) ?? fetch(request)),
    );
    return;
  }
  if (staticAsset(url, self.location.origin)) {
    event.respondWith(assets.handle({ request, event }));
    return;
  }
  if (
    request.destination === "image" &&
    !url.search &&
    !url.pathname.startsWith("/api/")
  ) {
    event.respondWith(imageResponse(request, url, event));
  }
});

self.addEventListener("sync", ((event: ExtendableEvent & { tag: string }) => {
  if (disabled || event.tag !== "bb-cart") return;
  event.waitUntil(
    (async () => {
      if ((await currentPolicy()).pwaCart) await syncBasket();
      for (const client of await self.clients.matchAll({ type: "window" }))
        client.postMessage({ type: "BB_SYNCED" });
    })(),
  );
}) as EventListener);
self.addEventListener("push", (event) =>
  event.waitUntil(handlePush(event, self)),
);
self.addEventListener("notificationclick", (event) =>
  event.waitUntil(openAlert(event, self)),
);
