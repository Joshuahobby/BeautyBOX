import type { PublicProduct } from "@/modules/catalog/catalog";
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
): PublicProduct {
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
