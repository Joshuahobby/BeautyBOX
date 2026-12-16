import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { canInvite, invitationDelay, mobileOff, hasMobile } from "@/pwa/config";
import { publicPhoto, shareable, staticAsset, storefront } from "@/pwa/policy";
import {
  asBasket,
  basket,
  changeBasket,
  clearDownloads,
  day,
  displayedLines,
  listings,
  limits,
  queueEdit,
  rememberCart,
  saveImage,
  saveListing,
  savedImage,
  store,
  usage,
  type Line,
} from "@/pwa/storage";
import { publicCatalog } from "@/pwa/catalog";
import { resolveEdit, syncBasket } from "@/pwa/sync";
import {
  pushFailure,
  stillRelevant,
} from "@/modules/notifications/push-handler";
import { allowedEndpoint } from "@/modules/notifications/push";
import { alertText } from "@/pwa/alerts";
import { handlePush, openAlert } from "@/pwa/worker-push";
import type { Cart } from "@/lib/types";

const item: Line = {
  id: "variant-1",
  title: "Cleanser",
  label: "Blue",
  price: 15000,
  quantity: 1,
  slug: "cleanser",
};
function live(quantity = 0, version = 1, cartId = "cart-a"): Cart {
  return {
    id: cartId,
    version,
    lines: quantity
      ? [
          {
            variantId: item.id,
            title: item.title,
            attributes: { colour: item.label },
            quantity,
            productSlug: item.slug,
            sku: "test",
            unitPriceRwf: item.price,
            regularUnitPriceRwf: null,
            offerPercentOff: null,
            previousUnitPriceRwf: null,
            lineTotalRwf: quantity * item.price,
            bundleNames: [],
            bundleSavingRwf: 0,
            availableQuantity: 4,
            issues: [],
          },
        ]
      : [],
    currency: "RWF",
    subtotalRwf: quantity * item.price,
    canCheckout: quantity > 0,
    expiresAt: "2099-01-01",
    checkoutId: "private-checkout",
    paymentPending: false,
    savedForLater: null,
  };
}

describe("Shopper app policy", () => {
  it("uses a two-hour dismissal and respects visit, engagement and installation", () => {
    const now = Date.now();
    expect(hasMobile(mobileOff)).toBe(false);
    expect(invitationDelay).toBe(120 * 60 * 1000);
    expect(canInvite(1, false, false, 0, now)).toBe(false);
    expect(canInvite(1, true, false, 0, now)).toBe(true);
    expect(canInvite(2, false, false, 0, now)).toBe(true);
    expect(canInvite(3, true, false, now, now + invitationDelay - 1)).toBe(
      false,
    );
    expect(canInvite(3, true, false, now, now + invitationDelay)).toBe(true);
    expect(canInvite(3, true, true, 0, now)).toBe(false);
  });
  it("excludes every private route, signed image, non-public response and external site", () => {
    const origin = "https://example.test";
    const media = "https://cdn.example.test/photos";
    for (const path of [
      "/staff",
      "/staff/settings",
      "/checkout",
      "/payment/123",
      "/orders/123",
      "/order-access",
      "/api/v1/cart",
      "/api/v1/neza/chat",
      "/api/v1/catalog/products",
      "/vendor",
      "/vendor/settings",
      "/vendor/sw.js",
      "/api/v1/vendor/onboarding",
      "/sell",
    ]) {
      expect(storefront(path)).toBe(false);
      expect(staticAsset(new URL(path, origin), origin)).toBe(false);
      expect(publicPhoto(new URL(path, origin), origin, media)).toBe(false);
    }
    expect(storefront("/products/a-1")).toBe(true);
    expect(
      staticAsset(new URL("/_next/static/chunks/123abc.js", origin), origin),
    ).toBe(true);
    expect(publicPhoto(new URL(media + "/x.webp"), origin, media)).toBe(true);
    expect(
      publicPhoto(new URL(media + "/x.webp?token=private"), origin, media),
    ).toBe(false);
    expect(
      publicPhoto(
        new URL("https://cdn.example.test/photos-other/x.webp"),
        origin,
        media,
      ),
    ).toBe(false);
    expect(
      shareable(
        new Response("x", {
          headers: { "Cache-Control": "private, no-store" },
        }),
      ),
    ).toBe(false);
    expect(shareable(new Response("x", { status: 404 }))).toBe(false);
  });
  it("shows only the approved localized status and opens a protected order path", async () => {
    const orderId = crypto.randomUUID();
    const showNotification = vi.fn(async () => {});
    const openWindow = vi.fn(async () => null);
    const worker = {
      registration: { showNotification },
      clients: { openWindow },
      location: { origin: "https://shop.example" },
    } as unknown as ServiceWorkerGlobalScope;
    const push = (kind: string, id: string) => handlePush({
      data: { json: () => ({kind, lang: "fr", orderId: id, title: "Customer", body: "RWF 3000", url: "https://other.example/"}) },
    } as unknown as PushEvent, worker);
    await push("MARKETING", orderId);
    expect(showNotification).not.toHaveBeenCalled();
    await push("PAYMENT", orderId);
    expect(showNotification).toHaveBeenCalledExactlyOnceWith("BeautyBOX", {
      body: alertText.PAYMENT[1],
      icon: "/pwa/icon-192.png",
      lang: "fr",
      data: {orderId},
    });
    const close = vi.fn();
    const tap = (id: string) => openAlert({
      notification: { close, data: {orderId:id} },
    } as unknown as NotificationEvent, worker);
    await tap(orderId);
    expect(openWindow).toHaveBeenCalledWith("https://shop.example/orders/" + orderId);
    await tap("https://other.example/");
    expect(openWindow).toHaveBeenLastCalledWith("https://shop.example/order-access");
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("restricts alert destinations and suppresses stale, unknown and duplicate sends", () => {
    expect(allowedEndpoint("https://web.push.apple.com/abc")).toBe(true);
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(
      true,
    );
    for (const endpoint of [
      "https://example.test/abc",
      "https://fcm.googleapis.com.example.test/a",
      "http://web.push.apple.com/a",
      "https://web.push.apple.com:9999/a",
      "https://name@web.push.apple.com/x",
    ])
      expect(allowedEndpoint(endpoint)).toBe(false);
    expect(pushFailure(503, 2)).toBe("retry");
    expect(pushFailure(429, 3)).toBe("stop");
    expect(pushFailure(undefined, 1)).toBe("unknown");
    expect(pushFailure(410, 1)).toBe("expired");
    expect(stillRelevant("CONFIRMED", "ON_HOLD", "PAID")).toBe(false);
    expect(stillRelevant("PAYMENT", "ON_HOLD", "PAID")).toBe(true);
    expect(stillRelevant("DISPATCHED", "DELIVERED", "PAID")).toBe(false);
    expect(Object.keys(alertText)).toHaveLength(5);
    expect(JSON.stringify(alertText)).not.toMatch(/\d|RWF|https?:/);
  });
});

describe("Device storage and reconciliation", () => {
  beforeEach(async () => {
    await clearDownloads();
    await changeBasket(() => asBasket(live()));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("separates languages, expires snapshots and preserves pending edits when clearing downloads", async () => {
    const at = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(at);
    await saveListing(
      { slug: "a", title: "A", image: null, options: [] },
      "fr",
    );
    await saveImage("photo", new Blob(["test"]));
    expect(await listings("en")).toEqual([]);
    expect(await listings("fr")).toHaveLength(1);
    await queueEdit(item);
    vi.mocked(Date.now).mockReturnValue(at + 7 * day);
    expect(await listings("fr")).toEqual([]);
    expect((await savedImage("photo"))?.size).toBe(4);
    await clearDownloads();
    expect(await usage()).toBe(0);
    expect((await basket())?.edits).toHaveLength(1);
    vi.mocked(Date.now).mockReturnValue(at + 30 * day);
    expect(await basket()).toBeUndefined();
  });
  it("bounds image count and bytes, and never saves checkout or payment fields", async () => {
    expect(limits.images).toEqual({
      age: 30 * day,
      bytes: 30000000,
      entries: 150,
    });
    expect(limits.products.bytes).toBe(5000000);
    const db = await store();
    const tx = db.transaction("images", "readwrite");
    for (let i = 0; i < 150; i++)
      await tx.store.put(
        { data: new Blob(["x"]), bytes: 1, at: Date.now() - 1000 + i },
        String(i),
      );
    await tx.done;
    await saveImage("new", new Blob(["image"]));
    expect(await db.count("images")).toBe(150);
    expect(await savedImage("0")).toBeUndefined();
    await saveImage("too-large", new Blob([new Uint8Array(30000001)]));
    expect(await savedImage("too-large")).toBeUndefined();
    expect(JSON.stringify(await rememberCart(live(1)))).not.toMatch(
      /checkout|payment|private|token|phone/i,
    );
  });
  it("evicts replaceable photos on quota pressure and never reports a failed write as saved", async () => {
    await saveImage("old", new Blob(["abc"]));
    await saveListing(
      { slug: "a", title: "A", image: null, options: [] },
      "en",
    );
    const fail = () => {
      throw new DOMException("full", "QuotaExceededError");
    };
    const put = vi
      .spyOn(IDBObjectStore.prototype, "put")
      .mockImplementationOnce(fail);
    expect((await queueEdit(item)).edits).toHaveLength(1);
    expect(await savedImage("old")).toBeUndefined();
    expect(await listings("en")).toHaveLength(1);
    put.mockImplementation(fail);
    await expect(queueEdit({ ...item, quantity: 2 })).rejects.toMatchObject({
      name: "QuotaExceededError",
    });
    put.mockRestore();
    expect((await basket())?.edits[0]?.quantity).toBe(1);
  });
  it("keeps only public API fields and invalidates every copy after a live product removal", async () => {
    const db = await store();
    await db.put(
      "policy",
      { ...mobileOff, pwaBrowse: true, lang: "en", mediaBase: "" },
      "shop",
    );
    const product = {
      slug: item.slug,
      title: item.title,
      variants: [],
      images: [
        { url: "/images/editorial/example.jpg?private=true", alt: "secret" },
      ],
      recipient: "private",
    };
    const page = new URL(
      "https://example.test/api/v1/catalog/products?q=synthetic-secret",
    );
    const detail = new URL(
      "https://example.test/api/v1/catalog/products/" + item.slug,
    );
    const read = (url: URL) => publicCatalog(new Request(url), url);
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { items: [product], total: 1, nextCursor: null },
          { headers: { "Cache-Control": "public" } },
        ),
      );
    vi.stubGlobal("fetch", request);
    await read(page);
    expect(JSON.stringify(await db.getAllKeys("products"))).not.toContain(
      "synthetic-secret",
    );
    request.mockRejectedValue(new Error("offline"));
    const cached = await read(page);
    expect(cached.headers.get("X-BeautyBOX-Offline")).toBeTruthy();
    expect(await cached.text()).not.toMatch(/recipient|secret|private/);
    await saveListing({ ...item, image: null, options: [] }, "fr");
    request.mockResolvedValueOnce(new Response("", { status: 404 }));
    expect((await read(detail)).status).toBe(404);
    await expect(read(page)).rejects.toThrow("offline");
    expect(await listings("fr")).toEqual([]);
  });
  it("reads back an ambiguous response instead of incrementing twice", async () => {
    await queueEdit(item);
    let server = live();
    let writes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init: RequestInit) => {
        if (init.method === "POST") {
          writes++;
          server = live(1, 2);
          throw Error("lost");
        }
        return Response.json(server);
      }),
    );
    await expect(syncBasket()).rejects.toThrow();
    await syncBasket();
    await syncBasket();
    expect(writes).toBe(1);
    expect((await basket())?.edits).toEqual([]);
  });
  it("merges unrelated versions but asks before overwriting a competing quantity", async () => {
    await rememberCart(live(1));
    await queueEdit({ ...item, quantity: 3 });
    const writes: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init: RequestInit) => {
        if (init.method === "POST") {
          writes.push(JSON.parse(String(init.body)));
          return Response.json({ cart: live(3, 5) });
        }
        return Response.json(live(2, 4));
      }),
    );
    await syncBasket();
    const conflict = (await basket())!.edits[0]!;
    expect(conflict.review).toEqual({ reason: "conflict", remote: 2 });
    expect(writes).toHaveLength(0);
    await resolveEdit(conflict.key, "accept");
    await syncBasket();
    expect(writes).toMatchObject([{ quantity: 3, expectedVersion: 4 }]);
    expect(displayedLines((await basket())!)[0]?.quantity).toBe(3);
  });
  it("blocks an expired guest and never restores a deletion into another cart", async () => {
    await rememberCart(live(1));
    await queueEdit({ ...item, quantity: 0 });
    const request = vi.fn(async () => Response.json(live(2, 3, "cart-b")));
    vi.stubGlobal("fetch", request);
    await syncBasket();
    const edit = (await basket())!.edits[0]!;
    expect(edit.review?.reason).toBe("session");
    await resolveEdit(edit.key, "restore");
    const restored = await basket();
    expect(restored?.cartId).toBe("cart-b");
    expect(restored?.edits).toEqual([]);
    expect(restored?.lines[0]?.quantity).toBe(2);
  });
});
