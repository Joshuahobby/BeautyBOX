import type { PublicProduct } from "@/modules/catalog/catalog";
import type { PublicShop } from "@/modules/shops/shops";
import { publicPhoto, shareable } from "./policy";
import {
  clearDownloads,
  limits,
  store,
  savePage,
  removeListing,
} from "./storage";
import type { Language } from "./locale";

// Hash the exact query so free-text searches never appear in persistent keys.
async function keyFor(url: URL, lang: Language) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(url.pathname + url.search),
  );
  return (
    "page/" +
    lang +
    "/" +
    Array.from(new Uint8Array(digest), (n) =>
      n.toString(16).padStart(2, "0"),
    ).join("")
  );
}

// Project the public contract explicitly. Future response metadata or a signed
// image URL must not become persistent just because the route is public.
function snapshot(
  p: PublicProduct,
  origin: string,
  base: string,
): Omit<PublicProduct, "ratingCount" | "ratingAverage"> {
  if (
    typeof p.slug !== "string" ||
    !Array.isArray(p.variants) ||
    !Array.isArray(p.images)
  )
    throw Error("Unexpected listing");
  const photo = (src: string) =>
    publicPhoto(new URL(src, origin), origin, base);
  const {
    id,
    slug,
    title,
    brand,
    categorySlug,
    categoryTitle,
    description,
    packSize,
    optionLabel,
    isDemo,
    offer,
  } = p;
  return {
    id,
    slug,
    title,
    brand,
    categorySlug,
    categoryTitle,
    description,
    packSize,
    optionLabel,
    isDemo,
    images: p.images
      .filter((i) => photo(i.url))
      .map(({ url, alt }) => ({ url, alt })),
    variants: p.variants.map(
      ({
        id,
        sku,
        attributes,
        priceRwf,
        regularPriceRwf,
        isAvailable,
        imageUrl,
      }) => ({
        id,
        sku,
        attributes,
        priceRwf,
        regularPriceRwf,
        isAvailable,
        imageUrl: imageUrl && photo(imageUrl) ? imageUrl : null,
      }),
    ),
    offer: offer
      ? {
          percentOff: offer.percentOff,
          campaign: offer.campaign,
          endsAt: offer.endsAt,
        }
      : null,
  };
}

export async function publicCatalog(request: Request, url: URL) {
  const db = await store().catch(() => null);
  const flags = await db?.get("policy", "shop").catch(() => undefined);
  if (!db || !flags?.pwaBrowse) return fetch(request);
  const key = await keyFor(url, flags.lang);
  let live: Response;
  try {
    live = await fetch(request, { cache: "no-store" });
  } catch (error) {
    const cached = await db.get("products", key);
    if (
      cached &&
      "json" in cached &&
      cached.at + limits.products.age > Date.now() &&
      (await db.get("policy", "shop"))?.pwaBrowse
    ) {
      return new Response(cached.json, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-BeautyBOX-Offline": String(cached.at),
        },
      });
    }
    await db.delete("products", key);
    throw error;
  }
  // HTTP answers, including a removal or access denial, always win.
  if (
    shareable(live) &&
    /\bpublic\b/i.test(live.headers.get("cache-control") ?? "") &&
    live.headers.get("content-type")?.startsWith("application/json")
  ) {
    try {
      const body = await live.clone().json();
      const page = Array.isArray(body?.items);
      const items = (page ? body.items : [body]).map((p: PublicProduct) =>
        snapshot(p, url.origin, flags.mediaBase),
      ) as PublicProduct[];
      const data = page
        ? { items, nextCursor: body.nextCursor, total: body.total }
        : items[0];
      if ((await db.get("policy", "shop"))?.pwaBrowse)
        await savePage(
          key,
          JSON.stringify(data),
          items.map((i) => i.slug),
        );
    } catch {
      await db.delete("products", key).catch(() => {});
    }
  } else {
    await db.delete("products", key).catch(() => {});
    if (
      [401, 403].includes(live.status) ||
      live.headers.get("X-BeautyBOX-Access") === "locked"
    )
      await clearDownloads().catch(() => {});
    if (
      [404, 410].includes(live.status) &&
      url.pathname.startsWith("/api/v1/catalog/products/")
    )
      await removeListing(url.pathname.split("/").at(-1)!).catch(() => {});
  }
  return live;
}

// Shops (Phase 2 M3c): GET /api/v1/shops and /api/v1/shops/<slug>.

type Day = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

function hoursSnapshot(hours: PublicShop["hours"]): PublicShop["hours"] {
  if (!hours || typeof hours !== "object") return null;
  const day = (name: Day) => {
    const value = hours[name];
    return value &&
      typeof value.opens === "string" &&
      typeof value.closes === "string"
      ? { opens: value.opens, closes: value.closes }
      : null;
  };
  return {
    timezone: "Africa/Kigali",
    mon: day("mon"),
    tue: day("tue"),
    wed: day("wed"),
    thu: day("thu"),
    fri: day("fri"),
    sat: day("sat"),
    sun: day("sun"),
  };
}

// The same rule as for a product: only what the public contract names is kept, and a logo or
// banner only when it is a public photo, so a later field or a signed address is never saved.
function shopSnapshot(shop: PublicShop, origin: string, base: string): PublicShop {
  if (!shop || typeof shop.slug !== "string" || typeof shop.name !== "string")
    throw Error("Unexpected shop");
  const photo = (src: string | null) => {
    if (typeof src !== "string" || !src) return null;
    try {
      return publicPhoto(new URL(src, origin), origin, base) ? src : null;
    } catch {
      return null;
    }
  };
  const {
    slug,
    name,
    isFirstParty,
    neighborhood,
    bio,
    ratingCount,
    ratingAverage,
    productCount,
    openNow,
    nextOpenLabel,
  } = shop;
  return {
    slug,
    name,
    isFirstParty,
    neighborhood,
    bio,
    logoUrl: photo(shop.logoUrl),
    bannerUrl: photo(shop.bannerUrl),
    ratingCount,
    ratingAverage,
    productCount,
    openNow,
    nextOpenLabel,
    hours: hoursSnapshot(shop.hours),
  };
}

type ShopAnswer =
  | { items: PublicShop[] }
  | { status: "OPEN"; shop: PublicShop }
  | { status: "PAUSED"; shopName: string; slug: string };

// Shop pages share the "products" store with product pages and listings, and a shop may have the
// same slug as a product. A shop is therefore named "shop:<slug>" in a saved page: a colon is never
// part of a slug, so removing a shop cannot remove a product, or the other way round.
export const shopListing = (slug: string) => "shop:" + slug;

/** What is kept of an answer, and the shops it names (so removing one removes every copy). */
function shopPage(
  body: ShopAnswer,
  slug: string | null,
  origin: string,
  base: string,
): { data: ShopAnswer; slugs: string[] } {
  if (slug === null) {
    if (!("items" in body) || !Array.isArray(body.items))
      throw Error("Unexpected shop list");
    const items = body.items.map((shop) => shopSnapshot(shop, origin, base));
    return { data: { items }, slugs: items.map((shop) => shopListing(shop.slug)) };
  }
  if ("status" in body && body.status === "OPEN") {
    const shop = shopSnapshot(body.shop, origin, base);
    return {
      data: { status: "OPEN", shop },
      slugs: [...new Set([shop.slug, slug])].map(shopListing),
    };
  }
  if (
    "status" in body &&
    body.status === "PAUSED" &&
    typeof body.shopName === "string" &&
    typeof body.slug === "string"
  )
    return {
      data: { status: "PAUSED", shopName: body.shopName, slug: body.slug },
      slugs: [...new Set([body.slug, slug])].map(shopListing),
    };
  throw Error("Unexpected shop");
}

export async function publicShopCatalog(request: Request, url: URL) {
  const db = await store().catch(() => null);
  const flags = await db?.get("policy", "shop").catch(() => undefined);
  // The shop routes take no query: one is never a reason for another saved copy.
  if (!db || !flags?.pwaBrowse || url.search) return fetch(request);
  const slug = /^\/api\/v1\/shops\/([\w-]+)$/.exec(url.pathname)?.[1] ?? null;
  const key = await keyFor(url, flags.lang);
  let live: Response;
  try {
    // Read without the shopper's cookies: what is saved is what anyone would be sent.
    live = await fetch(request, { credentials: "omit", cache: "no-store" });
  } catch (error) {
    const cached = await db.get("products", key);
    if (
      cached &&
      "json" in cached &&
      cached.at + limits.products.age > Date.now() &&
      (await db.get("policy", "shop"))?.pwaBrowse
    ) {
      return new Response(cached.json, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          "X-BeautyBOX-Offline": String(cached.at),
        },
      });
    }
    await db.delete("products", key);
    throw error;
  }
  // HTTP answers, including a removal or access denial, always win. An answer from behind the
  // access wall is never saved, whatever its other headers say.
  const locked = live.headers.get("X-BeautyBOX-Access") === "locked";
  if (
    !locked &&
    shareable(live) &&
    /\bpublic\b/i.test(live.headers.get("cache-control") ?? "") &&
    live.headers.get("content-type")?.startsWith("application/json")
  ) {
    try {
      const page = shopPage(
        (await live.clone().json()) as ShopAnswer,
        slug,
        url.origin,
        flags.mediaBase,
      );
      if ((await db.get("policy", "shop"))?.pwaBrowse)
        await savePage(key, JSON.stringify(page.data), page.slugs);
    } catch {
      await db.delete("products", key).catch(() => {});
    }
  } else {
    await db.delete("products", key).catch(() => {});
    if (locked || [401, 403].includes(live.status))
      await clearDownloads().catch(() => {});
    // A shop that is gone: its own saved page and every saved list that names it.
    if ([404, 410].includes(live.status) && slug)
      await removeListing(shopListing(slug)).catch(() => {});
  }
  return live;
}
