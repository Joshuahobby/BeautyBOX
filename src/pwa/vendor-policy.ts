// Request policy of the seller app's service worker (/vendor/sw.js, scope /vendor). The seller app
// is isolated from the shopper app: its own cache prefix, no shared names, and nothing private is
// ever stored. Only its own hashed offline screen files are kept, plus the public business phone.

export const VENDOR_CACHE_PREFIX = "bb-vendor-";
export const VENDOR_SCOPE = "/vendor";
export const VENDOR_WORKER_PATH = "/vendor/sw.js";
export const VENDOR_SHELL_PREFIX = "/pwa/vendor-offline-";

export type VendorRequestKind = "SHELL_ASSET" | "NAVIGATION" | "NEVER_CACHE";

/**
 * Exactly /vendor or a path under /vendor/. A service worker scope is a plain string prefix, so the
 * browser also sends /vendorx or /vendor-foo to this worker; those are never handled.
 */
export function inVendorScope(pathname: string): boolean {
  return pathname === VENDOR_SCOPE || pathname.startsWith(VENDOR_SCOPE + "/");
}

const SHELL_FILE = /^\/pwa\/vendor-offline-[0-9a-f]{16}\.(?:js|css)$/;

/**
 * SHELL_ASSET: a hashed offline screen file (served from the worker's cache).
 * NAVIGATION: a document load inside /vendor (network only; the offline screen when there is no network).
 * NEVER_CACHE: everything else, including every /api/** answer, RSC payload and /media/** photo.
 */
export function vendorRequestKind(url: URL, headers: Headers, mode: RequestMode): VendorRequestKind {
  const rsc = headers.has("rsc") || headers.has("next-router-state-tree") || headers.has("next-router-prefetch") || url.searchParams.has("_rsc");
  if (rsc || url.pathname.startsWith("/api/") || url.pathname.startsWith("/media/")) return "NEVER_CACHE";
  if (mode === "navigate") return inVendorScope(url.pathname) ? "NAVIGATION" : "NEVER_CACHE";
  if (!url.search && !url.hash && SHELL_FILE.test(url.pathname)) return "SHELL_ASSET";
  return "NEVER_CACHE";
}

/**
 * The public business phone shown on the offline screen, or null. Only a phone-number shape is kept
 * (an optional leading + and 8 to 15 digits); anything else is dropped.
 */
export function vendorSupportPhone(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const raw = value.trim();
  if (raw.length > 24 || !/^[+\d\s().-]+$/.test(raw)) return null;
  const compact = raw.replace(/[\s().-]/g, "");
  return /^\+?\d{8,15}$/.test(compact) ? compact : null;
}

/** A same-origin path inside the seller app (path and query only), or null. */
export function vendorPath(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  if (/[\u0000-\u001f\s]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, "https://vendor.invalid");
  } catch {
    return null;
  }
  if (url.origin !== "https://vendor.invalid" || !inVendorScope(url.pathname)) return null;
  return url.pathname + url.search;
}

export type VendorPushMessage = { title: string; body: string; path: string };

/** A push carries a title, a body and a /vendor path only; anything else in the payload is ignored. */
export function vendorPushMessage(value: unknown): VendorPushMessage | null {
  if (!value || typeof value !== "object") return null;
  const { title, body, path } = value as Record<string, unknown>;
  if (typeof title !== "string" || typeof body !== "string") return null;
  const cleanTitle = title.trim();
  const cleanBody = body.trim();
  if (!cleanTitle || cleanTitle.length > 120 || cleanBody.length > 500) return null;
  return { title: cleanTitle, body: cleanBody, path: vendorPath(path) ?? VENDOR_SCOPE };
}

/**
 * The static offline screen. It carries no seller data: the copy, a Try again button and, when
 * settings give one, the public business WhatsApp and phone links. No inline script or style.
 */
export function vendorOfflineHtml(shellPath: string, phone: string | null): string {
  const contact = vendorSupportPhone(phone);
  const digits = contact?.replace(/\D/g, "") ?? "";
  const help = contact
    ? `<section class="help" aria-labelledby="help-title"><h2 id="help-title">Urgent help</h2>` +
      `<p>Contact BeautyBOX Operations.</p><div class="links">` +
      `<a href="https://wa.me/${digits}" target="_blank" rel="noopener noreferrer">WhatsApp BeautyBOX</a>` +
      `<a href="tel:${contact}">Call ${contact}</a></div></section>`
    : "";
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
    `<meta name="theme-color" content="#FCF6F1"><meta name="robots" content="noindex, nofollow">` +
    `<title>BeautyBOX Seller</title>` +
    `<link rel="stylesheet" href="${shellPath}.css"><script defer src="${shellPath}.js"></script>` +
    `</head><body><main><header><strong>BeautyBOX Seller</strong></header>` +
    `<section class="notice" aria-labelledby="offline-title"><h1 id="offline-title">No internet connection.</h1>` +
    `<p>Check mobile data and tap Try again.</p>` +
    `<button type="button" id="retry">Try again</button><p id="status" role="status"></p></section>` +
    help +
    `</main></body></html>`
  );
}
