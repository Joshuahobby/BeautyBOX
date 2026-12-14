import { openDB, type DBSchema, type IDBPDatabase } from "idb";
import type { Cart } from "@/lib/types";
import type { MobileFlags } from "./config";
import type { Language } from "./locale";

export const day = 86_400_000;
export const limits = {
  images: { age: 30 * day, bytes: 30_000_000, entries: 150 },
  products: { age: 7 * day, bytes: 5_000_000, entries: 2000 },
};
export type Option = {
  id: string;
  label: string;
  price: number;
  available: boolean;
};
export type Product = {
  slug: string;
  title: string;
  image: string | null;
  options: Option[];
};
export type Listing = Product & { at: number; bytes: number; lang: Language };
export type Line = {
  id: string;
  title: string;
  slug: string;
  label: string;
  price: number;
  quantity: number;
};
export type Review = {
  reason: "conflict" | "stock" | "price" | "session";
  remote: number;
  available?: number;
  price?: number;
};
export type Edit = Line & {
  base: number;
  version: number;
  key: string;
  at: number;
  review?: Review;
};
export type Basket = {
  cartId: string;
  version: number;
  at: number;
  lines: Line[];
  edits: Edit[];
};
export type Policy = MobileFlags & { mediaBase: string; lang: Language };
type Photo = { data: Blob; bytes: number; at: number };
type Page = { json: string; slugs: string[]; bytes: number; at: number };
interface Store extends DBSchema {
  products: { key: string; value: Listing | Page };
  images: { key: string; value: Photo };
  basket: { key: string; value: Basket };
  policy: { key: string; value: Policy };
}

let opening: Promise<IDBPDatabase<Store>> | undefined;
export function store() {
  opening ??= openDB<Store>("beautybox-shop", 1, {
    upgrade(db) {
      db.createObjectStore("products");
      db.createObjectStore("images");
      db.createObjectStore("basket");
      db.createObjectStore("policy");
    },
    blocking() {
      void opening?.then((db) => db.close());
      opening = undefined;
    },
    terminated() {
      opening = undefined;
    },
  }).catch((error: unknown) => {
    opening = undefined;
    throw error;
  });
  return opening;
}

// Evict in the same transaction as the write, so concurrent downloads cannot overshoot.
async function bounded(
  name: "images" | "products",
  write?: { key: string; value: Photo | Listing | Page },
) {
  const db = await store();
  const tx = db.transaction(name, "readwrite");
  const cap = limits[name];
  const cutoff = Date.now() - cap.age;
  const rows: { key: string; bytes: number; at: number }[] = [];
  let bytes = 0;
  let cursor = await tx.store.openCursor();
  while (cursor) {
    const { at, bytes: size } = cursor.value;
    if (at <= cutoff || cursor.key === write?.key) await cursor.delete();
    else {
      rows.push({ key: cursor.key, bytes: size, at });
      bytes += size;
    }
    cursor = await cursor.continue();
  }
  if (write && write.value.bytes <= cap.bytes) {
    rows.sort((a, b) => a.at - b.at);
    while (
      rows.length &&
      (rows.length >= cap.entries || bytes + write.value.bytes > cap.bytes)
    ) {
      const oldest = rows.shift()!;
      await tx.store.delete(oldest.key);
      bytes -= oldest.bytes;
    }
    await tx.store.put(write.value, write.key);
    bytes += write.value.bytes;
  }
  await tx.done;
  return bytes;
}

// Public API pages share the listing budget with viewed product summaries.
export async function savePage(key: string, json: string, slugs: string[]) {
  const bytes = new Blob([json, JSON.stringify(slugs)]).size;
  if (bytes <= limits.products.bytes)
    await bounded("products", {
      key,
      value: { json, slugs, at: Date.now(), bytes },
    });
}
export const listingKey = (slug: string, lang: Language) => lang + "/" + slug;
export async function saveListing(
  item: Product,
  lang: Language,
  at = Date.now(),
) {
  const bytes = new Blob([JSON.stringify(item)]).size;
  if (bytes > limits.products.bytes) return;
  await bounded("products", {
    key: listingKey(item.slug, lang),
    value: { ...item, lang, at, bytes },
  });
}
export async function listings(lang: Language) {
  await bounded("products");
  return (await (await store()).getAll("products"))
    .filter((p): p is Listing => "lang" in p && p.lang === lang)
    .sort((a, b) => b.at - a.at);
}
export async function removeListing(slug: string) {
  const db = await store();
  const tx = db.transaction(["products", "images"], "readwrite");
  let cursor = await tx.objectStore("products").openCursor();
  while (cursor) {
    const row = cursor.value;
    if (
      "json" in row ? !row.slugs || row.slugs.includes(slug) : row.slug === slug
    ) {
      if ("image" in row && row.image)
        await tx.objectStore("images").delete(row.image);
      await cursor.delete();
    }
    cursor = await cursor.continue();
  }
  await tx.done;
}
export const saveImage = (url: string, data: Blob) =>
  bounded("images", {
    key: url,
    value: { data, bytes: data.size, at: Date.now() },
  });
export async function savedImage(url: string) {
  const db = await store();
  const image = await db.get("images", url);
  if (!image) return;
  if (image.at + limits.images.age <= Date.now()) {
    await db.delete("images", url);
    return;
  }
  return image.data;
}
export async function usage() {
  const [images, products] = await Promise.all([
    bounded("images"),
    bounded("products"),
  ]);
  return images + products;
}
export async function clearDownloads() {
  const db = await store();
  const tx = db.transaction(["products", "images"], "readwrite");
  await Promise.all([
    tx.objectStore("products").clear(),
    tx.objectStore("images").clear(),
    tx.done,
  ]);
}

export function asBasket(cart: Cart): Basket {
  return {
    cartId: cart.id,
    version: cart.version,
    at: Date.now(),
    edits: [],
    lines: cart.lines.map((l) => ({
      id: l.variantId,
      slug: l.productSlug,
      title: l.title,
      label: Object.values(l.attributes).join(" / "),
      price: l.unitPriceRwf,
      quantity: l.quantity,
    })),
  };
}
export function displayedLines(basket: Basket) {
  const lines = new Map(basket.lines.map((l) => [l.id, l]));
  for (const edit of basket.edits) {
    if (edit.quantity) lines.set(edit.id, edit);
    else lines.delete(edit.id);
  }
  return [...lines.values()];
}
export function asPendingCart(basket: Basket): Cart {
  const lines = displayedLines(basket).map((l) => ({
    variantId: l.id,
    productSlug: l.slug,
    title: l.title,
    sku: "",
    attributes: { option: l.label },
    quantity: l.quantity,
    unitPriceRwf: l.price,
    previousUnitPriceRwf: null,
    regularUnitPriceRwf: null,
    offerPercentOff: null,
    bundleSavingRwf: 0,
    bundleNames: [],
    lineTotalRwf: l.price * l.quantity,
    availableQuantity: 99,
    issues: [],
  }));
  return {
    id: basket.cartId,
    version: basket.version,
    expiresAt: new Date(basket.at + 30 * day).toISOString(),
    lines,
    subtotalRwf: lines.reduce((s, l) => s + l.lineTotalRwf, 0),
    currency: "RWF",
    canCheckout: false,
    paymentPending: false,
    checkoutId: null,
    savedForLater: null,
  };
}

// A single transaction serialises edits across browser tabs and worker instances.
export async function changeBasket(
  change: (b: Basket | undefined) => Basket | undefined,
) {
  const tx = (await store()).transaction("basket", "readwrite");
  const raw = await tx.store.get("current");
  const cutoff = Date.now() - 30 * day;
  const before =
    raw && raw.at > cutoff
      ? { ...raw, edits: raw.edits.filter((e) => e.at > cutoff) }
      : undefined;
  const after = change(before);
  // Await both the request and its commit. A quota error can occur at either point.
  if (after) await Promise.all([tx.store.put(after, "current"), tx.done]);
  else if (raw) await Promise.all([tx.store.delete("current"), tx.done]);
  else await tx.done;
  return after;
}
export const basket = () => changeBasket((current) => current);
// Don't create a PWA database on a first visit with the rollout switched off.
export async function retainedBasket() {
  if (typeof indexedDB === "undefined") return;
  if (typeof indexedDB.databases === "function") {
    if (
      !(await indexedDB.databases()).some((db) => db.name === "beautybox-shop")
    )
      return;
  } else {
    try {
      if (!localStorage.getItem("bb_used_cart")) return;
    } catch {
      return;
    }
  }
  return basket();
}
export function rememberCart(cart: Cart) {
  if (typeof window !== "undefined") {
    try {
      localStorage.setItem("bb_used_cart", "1");
    } catch {}
  }
  return changeBasket((current) => {
    if (current?.edits.length) {
      if (current.cartId !== cart.id) return current;
      if (current.version > cart.version) return current;
      return { ...asBasket(cart), edits: current.edits };
    }
    if (current?.cartId === cart.id && current.version > cart.version)
      return current;
    return asBasket(cart);
  });
}
export async function queueEdit(line: Line) {
  if (
    !Number.isInteger(line.quantity) ||
    line.quantity < 0 ||
    line.quantity > 99
  )
    throw Error("quantity");
  const save = () =>
    changeBasket((current) => {
      if (!current) return;
      const existing = current.edits.find((e) => e.id === line.id);
      if (
        existing?.review ||
        current.edits.some((e) => e.review?.reason === "session")
      )
        return current;
      const base =
        existing?.base ??
        current.lines.find((l) => l.id === line.id)?.quantity ??
        0;
      const edits = current.edits.filter((e) => e.id !== line.id);
      // Keep a coalesced tombstone even at the original quantity. An earlier send might
      // have reached the server while this tab was offline and needs a fresh read-back.
      edits.push({
        id: line.id,
        slug: line.slug,
        title: line.title,
        label: line.label,
        price: line.price,
        quantity: line.quantity,
        base,
        version: current.version,
        key: crypto.randomUUID(),
        at: Date.now(),
      });
      return { ...current, edits, at: Date.now() };
    });
  let result: Basket | undefined;
  try {
    result = await save();
  } catch (error) {
    if (!(error instanceof DOMException) || error.name !== "QuotaExceededError")
      throw error;
    // Downloads can be replaced. Discard photos first and retry the atomic edit.
    const db = await store();
    await db.clear("images");
    try {
      result = await save();
    } catch (retry) {
      if (
        !(retry instanceof DOMException) ||
        retry.name !== "QuotaExceededError"
      )
        throw retry;
      await db.clear("products");
      result = await save();
    }
  }
  const queued = result?.edits.find((e) => e.id === line.id);
  if (!result || !queued || queued.review || queued.quantity !== line.quantity)
    throw Error("review");
  return result;
}
