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
import { publicCatalog, publicShopCatalog } from "@/pwa/catalog";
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
      // Shopper accounts (Phase 2 M4a, DR-199): nothing about an account is ever stored on the device.
      "/login",
      "/login/google/callback",
      "/account",
      "/orders",
      "/api/v1/account/session",
      "/api/v1/account/codes",
      "/api/v1/account/profile",
      "/api/v1/account/addresses",
      "/api/v1/account/favorites",
      "/api/v1/account/orders",
      "/api/v1/account/claim-codes",
      "/api/v1/account/deletion",
      "/api/v1/orders/123/claim",
      "/api/v1/orders/123/reorder",
    ]) {
      expect(storefront(path), path).toBe(false);
      expect(staticAsset(new URL(path, origin), origin)).toBe(false);
      expect(publicPhoto(new URL(path, origin), origin, media)).toBe(false);
    }
    // Every account answer also says so itself, whatever address it came from.
    expect(
      shareable(
        new Response("{}", {
          headers: { "Cache-Control": "private, no-store, max-age=0" },
        }),
      ),
    ).toBe(false);
    expect(storefront("/products/a-1")).toBe(true);
    // The shop directory and one shop's page (Phase 2 M3c), never anything below or beside them.
    expect(storefront("/shops")).toBe(true);
    expect(storefront("/shops/glow-kigali")).toBe(true);
    for (const path of [
      "/shops/a/b",
      "/shops/",
      "/shops/glow-kigali/",
      "/shops/glow kigali",
      "/shops/glow.kigali",
      "/shopsx",
      "/api/v1/shops",
      "/api/v1/shops/glow-kigali",
    ])
      expect(storefront(path), path).toBe(false);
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
  describe("Public shops (Phase 2 M3c)", () => {
    const origin = "https://example.test";
    const list = new URL(origin + "/api/v1/shops");
    const detail = new URL(origin + "/api/v1/shops/glow-kigali");
    const shop = {
      slug: "glow-kigali",
      name: "Glow Kigali",
      isFirstParty: false,
      neighborhood: "Kimihurura",
      bio: "Synthetic shop",
      logoUrl: "/images/marketplace/glow/logo.webp",
      bannerUrl: "/images/marketplace/glow/banner.webp?token=private",
      ratingCount: 3,
      ratingAverage: 4.5,
      productCount: 4,
      openNow: true,
      nextOpenLabel: null,
      hours: {
        timezone: "Africa/Kigali",
        mon: { opens: "09:00", closes: "18:00", staffNote: "private" },
        tue: null,
        wed: null,
        thu: null,
        fri: null,
        sat: null,
        sun: null,
        ownerPhone: "private",
      },
      // Nothing below is in the public contract: none of it may reach the device.
      payoutAccount: "private",
      ownerEmail: "private",
      location: { lat: -1.95, lng: 30.06, private: true },
    };
    const pub = { headers: { "Cache-Control": "public, max-age=30" } };
    const read = (url: URL) => publicShopCatalog(new Request(url), url);
    const allow = async (pwaBrowse = true) =>
      (await store()).put(
        "policy",
        { ...mobileOff, pwaBrowse, lang: "en", mediaBase: "" },
        "shop",
      );
    const saved = async () =>
      (await (await store()).getAll("products")).map((row) =>
        "json" in row ? row.json : JSON.stringify(row),
      );

    it("reads shops without the shopper's cookies and keeps only public fields and public photos", async () => {
      await allow();
      const request = vi
        .fn()
        .mockResolvedValueOnce(Response.json({ items: [shop], internal: "private" }, pub));
      vi.stubGlobal("fetch", request);
      const live = await read(list);
      // The shopper is always answered by the server's own response.
      expect(((await live.json()) as { items: unknown[] }).items).toHaveLength(1);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0]?.[1]).toEqual({
        credentials: "omit",
        cache: "no-store",
      });

      const copies = await saved();
      expect(copies).toHaveLength(1);
      const kept = JSON.parse(copies[0]!) as { items: Record<string, unknown>[] };
      expect(Object.keys(kept).sort()).toEqual(["items"]);
      expect(Object.keys(kept.items[0]!).sort()).toEqual(
        [
          "bannerUrl",
          "bio",
          "hours",
          "isFirstParty",
          "logoUrl",
          "name",
          "neighborhood",
          "nextOpenLabel",
          "openNow",
          "productCount",
          "ratingAverage",
          "ratingCount",
          "slug",
        ].sort(),
      );
      expect(kept.items[0]).toMatchObject({
        slug: "glow-kigali",
        logoUrl: "/images/marketplace/glow/logo.webp",
        // A signed address is not a public photo: it is dropped, not saved.
        bannerUrl: null,
        hours: { timezone: "Africa/Kigali", mon: { opens: "09:00", closes: "18:00" }, tue: null },
      });
      expect(copies[0]).not.toMatch(/private|token|payout|owner|location|staffNote|internal/i);

      // Offline: the saved copy, marked as such, and never the stripped fields.
      request.mockRejectedValue(new Error("offline"));
      const cached = await read(list);
      expect(Number(cached.headers.get("X-BeautyBOX-Offline"))).toBeGreaterThan(0);
      expect(cached.headers.get("Cache-Control")).toBe("no-store");
      const text = await cached.text();
      expect(text).toContain("Glow Kigali");
      expect(text).not.toMatch(/private|token|payout|owner/i);
      // Nothing was saved for a shop page that was never read.
      await expect(read(detail)).rejects.toThrow("offline");
    });

    it("keeps an open and a paused shop page, and drops a logo from another site", async () => {
      await allow();
      const request = vi.fn().mockResolvedValueOnce(
        Response.json(
          {
            status: "OPEN",
            shop: { ...shop, logoUrl: "https://elsewhere.example/logo.webp", bannerUrl: "/images/marketplace/glow/banner.webp" },
            draftNote: "private",
          },
          pub,
        ),
      );
      vi.stubGlobal("fetch", request);
      await read(detail);
      const open = JSON.parse((await saved())[0]!) as { status: string; shop: Record<string, unknown> };
      expect(Object.keys(open).sort()).toEqual(["shop", "status"]);
      expect(open.shop).toMatchObject({ logoUrl: null, bannerUrl: "/images/marketplace/glow/banner.webp" });

      request.mockResolvedValueOnce(
        Response.json({ status: "PAUSED", shopName: "Glow Kigali", slug: "glow-kigali", reason: "private" }, pub),
      );
      await read(detail);
      expect((await saved()).map((copy) => JSON.parse(copy))).toEqual([
        { status: "PAUSED", shopName: "Glow Kigali", slug: "glow-kigali" },
      ]);

      // An answer of an unknown shape is never saved, and the earlier copy goes with it.
      request.mockResolvedValueOnce(Response.json({ status: "SOMETHING_NEW", shop }, pub));
      await read(detail);
      expect(await saved()).toEqual([]);
    });

    it("never saves a private, no-store, non-JSON or query answer, or anything while browsing is off", async () => {
      await allow();
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      const unshareable: Record<string, string>[] = [
        { "Cache-Control": "private, max-age=30" },
        { "Cache-Control": "public, no-store" },
        { "Cache-Control": "max-age=30" },
        {},
      ];
      for (const headers of unshareable) {
        request.mockResolvedValueOnce(Response.json({ items: [shop] }, { headers }));
        expect((await read(list)).status).toBe(200);
        expect(await saved(), JSON.stringify(headers)).toEqual([]);
      }
      request.mockResolvedValueOnce(
        new Response("<html>", { headers: { "Cache-Control": "public", "Content-Type": "text/html" } }),
      );
      await read(list);
      expect(await saved()).toEqual([]);

      // A query is passed through untouched: no cookie change, no saved copy, no offline copy.
      const query = new URL(origin + "/api/v1/shops?q=synthetic");
      request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
      await read(query);
      expect(request.mock.lastCall).toHaveLength(1);
      expect(await saved()).toEqual([]);

      // A newer public answer replaces a saved copy; a later private one removes it.
      request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
      await read(list);
      expect(await saved()).toHaveLength(1);
      request.mockResolvedValueOnce(
        Response.json({ items: [shop] }, { headers: { "Cache-Control": "private" } }),
      );
      await read(list);
      expect(await saved()).toEqual([]);

      await allow(false);
      request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
      await read(list);
      expect(request.mock.lastCall).toHaveLength(1);
      expect(await saved()).toEqual([]);
    });

    it("clears every download when access is refused or the shop is locked", async () => {
      await allow();
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      const fill = async () => {
        request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
        await read(list);
        await saveListing({ slug: "cleanser", title: "Cleanser", image: null, options: [] }, "en");
        await saveImage("photo", new Blob(["test"]));
        expect(await usage()).toBeGreaterThan(0);
      };
      for (const refused of [
        new Response("", { status: 401 }),
        new Response("", { status: 403 }),
        Response.json({ items: [] }, { headers: { "Cache-Control": "public", "X-BeautyBOX-Access": "locked" } }),
      ]) {
        await fill();
        request.mockResolvedValueOnce(refused);
        expect((await read(list)).status).toBe(refused.status);
        expect(await usage(), String(refused.status)).toBe(0);
        expect(await listings("en")).toEqual([]);
        expect(await savedImage("photo")).toBeUndefined();
      }
      // A server fault is not a refusal: the device keeps what it had for the next offline visit.
      await fill();
      request.mockResolvedValueOnce(new Response("", { status: 500 }));
      await read(detail);
      expect(await listings("en")).toHaveLength(1);
      expect(await saved()).toHaveLength(2);
    });

    it("removes a shop that is gone from its own page and from every saved list", async () => {
      await allow();
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      const other = { ...shop, slug: "other-shop", name: "Other Shop" };
      for (const status of [404, 410]) {
        request.mockResolvedValueOnce(Response.json({ items: [shop, other] }, pub));
        await read(list);
        request.mockResolvedValueOnce(Response.json({ status: "OPEN", shop }, pub));
        await read(detail);
        const elsewhere = new URL(origin + "/api/v1/shops/other-shop");
        request.mockResolvedValueOnce(Response.json({ status: "OPEN", shop: other }, pub));
        await read(elsewhere);
        expect(await saved()).toHaveLength(3);

        request.mockResolvedValueOnce(new Response("", { status }));
        expect((await read(detail)).status).toBe(status);
        // The list named the removed shop, so it goes too; the other shop's own page stays.
        const left = await saved();
        expect(left, String(status)).toHaveLength(1);
        expect(left[0]).toContain("other-shop");
        expect(left[0]).not.toContain("glow-kigali");

        request.mockRejectedValueOnce(new Error("offline"));
        await expect(read(list)).rejects.toThrow("offline");
        request.mockRejectedValueOnce(new Error("offline"));
        await expect(read(detail)).rejects.toThrow("offline");
        request.mockRejectedValueOnce(new Error("offline"));
        expect((await read(elsewhere)).headers.get("X-BeautyBOX-Offline")).toBeTruthy();
        await clearDownloads();
      }
      // A missing list address removes nothing but its own copy.
      request.mockResolvedValueOnce(Response.json({ status: "OPEN", shop }, pub));
      await read(detail);
      request.mockResolvedValueOnce(new Response("", { status: 404 }));
      await read(list);
      expect(await saved()).toHaveLength(1);
    });

    it("keeps a product when a shop with the same slug is gone, and the shop when the product is gone", async () => {
      await allow();
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      // A shop and a product are different things kept in one store, and may share a slug.
      const slug = shop.slug;
      const product = { slug, title: "Glow Kigali serum", variants: [], images: [] };
      const productList = new URL(origin + "/api/v1/catalog/products");
      const productDetail = new URL(origin + "/api/v1/catalog/products/" + slug);
      const photo = origin + "/images/products/glow-kigali.webp";
      const readProduct = (url: URL) => publicCatalog(new Request(url), url);
      const savedOffline = async (reader: (url: URL) => Promise<Response>, url: URL) => {
        request.mockRejectedValueOnce(new Error("offline"));
        try {
          return (await reader(url)).headers.has("X-BeautyBOX-Offline");
        } catch {
          return false;
        }
      };
      const fill = async () => {
        await clearDownloads();
        request.mockResolvedValueOnce(Response.json({ items: [product], total: 1, nextCursor: null }, pub));
        await readProduct(productList);
        request.mockResolvedValueOnce(Response.json(product, pub));
        await readProduct(productDetail);
        await saveListing({ slug, title: product.title, image: photo, options: [] }, "en");
        await saveImage(photo, new Blob(["photo"]));
        request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
        await read(list);
        request.mockResolvedValueOnce(Response.json({ status: "OPEN", shop }, pub));
        await read(detail);
        // Two product pages, the viewed product, the shop list and the shop's page.
        expect(await saved()).toHaveLength(5);
      };

      for (const status of [404, 410]) {
        // The shop is gone: its page and the list that named it go, and nothing of the product.
        await fill();
        request.mockResolvedValueOnce(new Response("", { status }));
        expect((await read(detail)).status).toBe(status);
        expect(await savedOffline(read, detail), String(status)).toBe(false);
        expect(await savedOffline(read, list), String(status)).toBe(false);
        expect((await listings("en")).map((row) => row.slug), String(status)).toEqual([slug]);
        expect((await savedImage(photo))?.size, String(status)).toBe(5);
        expect(await savedOffline(readProduct, productList), String(status)).toBe(true);
        expect(await savedOffline(readProduct, productDetail), String(status)).toBe(true);

        // The product is gone: every copy of it and its photo go, and nothing of the shop.
        await fill();
        request.mockResolvedValueOnce(new Response("", { status }));
        expect((await readProduct(productDetail)).status).toBe(status);
        expect(await listings("en"), String(status)).toEqual([]);
        expect(await savedImage(photo), String(status)).toBeUndefined();
        expect(await savedOffline(readProduct, productList), String(status)).toBe(false);
        expect(await savedOffline(readProduct, productDetail), String(status)).toBe(false);
        expect(await savedOffline(read, list), String(status)).toBe(true);
        expect(await savedOffline(read, detail), String(status)).toBe(true);
      }
    });

    it("keeps a product when a shop's page with the same slug is gone, in the service worker", async () => {
      await allow();
      const request = vi.fn();
      vi.stubGlobal("fetch", request);
      // The worker file registers its listeners on "self" when it loads; it is loaded once, here.
      const listeners = new Map<string, (event: unknown) => void>();
      vi.stubGlobal("self", {
        addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
        location: { origin },
      });
      vi.stubGlobal("__SHELL__", "test");
      await import("@/pwa/worker");
      const open = async (path: string, status: number) => {
        request.mockResolvedValueOnce(new Response("", { status }));
        let answer: Promise<Response> | undefined;
        listeners.get("fetch")!({
          // A navigation cannot be built with "new Request" outside a browser.
          request: { method: "GET", mode: "navigate", destination: "document", url: origin + path, headers: new Headers() },
          respondWith: (response: Promise<Response>) => { answer = response; },
        });
        expect(answer, path).toBeDefined();
        expect((await answer!).status).toBe(status);
      };
      const slug = shop.slug;
      const fill = async () => {
        await clearDownloads();
        await saveListing({ slug, title: "Glow Kigali serum", image: "photo", options: [] }, "en");
        await saveImage("photo", new Blob(["photo"]));
        request.mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
        await read(list);
        request.mockResolvedValueOnce(Response.json({ status: "OPEN", shop }, pub));
        await read(detail);
        expect(await saved()).toHaveLength(3);
      };

      for (const status of [404, 410]) {
        await fill();
        await open("/shops/" + slug, status);
        expect((await listings("en")).map((row) => row.slug), String(status)).toEqual([slug]);
        expect((await savedImage("photo"))?.size, String(status)).toBe(5);
        // Only the viewed product is left: the shop's page and the list that named it are gone.
        expect(await saved(), String(status)).toHaveLength(1);

        await fill();
        await open("/products/" + slug, status);
        expect(await listings("en"), String(status)).toEqual([]);
        expect(await savedImage("photo"), String(status)).toBeUndefined();
        const left = await saved();
        expect(left, String(status)).toHaveLength(2);
        expect(left.every((copy) => copy.includes("Glow Kigali")), String(status)).toBe(true);
      }
      // A page that loads removes nothing.
      await fill();
      await open("/shops/" + slug, 200);
      await open("/products/" + slug, 200);
      expect(await saved()).toHaveLength(3);
    });

    it("stops serving a saved shop after seven days or once browsing is switched off", async () => {
      await allow();
      const at = Date.now();
      vi.spyOn(Date, "now").mockReturnValue(at);
      const request = vi.fn().mockResolvedValueOnce(Response.json({ items: [shop] }, pub));
      vi.stubGlobal("fetch", request);
      await read(list);
      request.mockRejectedValue(new Error("offline"));
      vi.mocked(Date.now).mockReturnValue(at + 7 * day - 1);
      expect((await read(list)).headers.get("X-BeautyBOX-Offline")).toBe(String(at));
      vi.mocked(Date.now).mockReturnValue(at + 7 * day);
      await expect(read(list)).rejects.toThrow("offline");
      expect(await saved()).toEqual([]);

      // Browsing switched off while the device is offline: a saved copy is not read.
      vi.mocked(Date.now).mockReturnValue(at);
      for (const [url, body] of [
        [list, { items: [shop] }],
        [detail, { status: "OPEN", shop }],
      ] as const) {
        await allow();
        request.mockResolvedValueOnce(Response.json(body, pub));
        await read(url);
        expect(await saved(), url.pathname).toHaveLength(1);
        await allow(false);
        await expect(read(url), url.pathname).rejects.toThrow("offline");
        // The request is passed through as it came: no saved copy is looked for.
        expect(request.mock.lastCall, url.pathname).toHaveLength(1);
        expect(await saved(), url.pathname).toHaveLength(1);

        // Switched off after the request left and before the network failed: still not read, and
        // the copy is removed.
        await allow();
        request.mockImplementationOnce(async () => {
          await allow(false);
          throw new Error("offline");
        });
        await expect(read(url), url.pathname).rejects.toThrow("offline");
        expect(await saved(), url.pathname).toEqual([]);

        // Switched off while the answer was on its way: the shopper gets the live answer and the
        // device keeps nothing of it.
        await allow();
        request.mockImplementationOnce(async () => {
          await allow(false);
          return Response.json(body, pub);
        });
        const answer = await read(url);
        expect(answer.status, url.pathname).toBe(200);
        expect(answer.headers.has("X-BeautyBOX-Offline"), url.pathname).toBe(false);
        expect(await answer.text(), url.pathname).toContain("Glow Kigali");
        expect(await saved(), url.pathname).toEqual([]);
      }
    });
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
