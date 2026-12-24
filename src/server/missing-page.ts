import "server-only";
import { policyFor } from "@/content/policies";
import { isPublicProductSlug } from "@/modules/catalog/catalog";
import { currentSettings } from "@/modules/settings/settings";
import { isPublicShopSlug } from "@/modules/shops/shops";
import { logEvent } from "./log";

// The shop's loading screens start streaming before a product, help or shop page knows whether
// its item exists, which fixes the status at 200 (Next.js "Status codes"). The proxy asks here
// first, so a page load of a missing item can be answered with a real 404 instead. A marketplace
// shop that is hidden, unapproved, suspended or unknown is such a miss (DR-189); a paused shop is
// not, because it still has its "taking a short break" page.

const ITEM_PAGE = /^\/(products|help|shops)\/([^/]+)\/?$/;

/** A browser or crawler loading the page itself, not a router fetch or prefetch. */
export function isDocumentRequest(headers: Headers, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const dest = headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (headers.get("accept") ?? "").includes("text/html");
}

/**
 * True only when the address names a product, help topic or shop that is known not to exist.
 * Anything else, including a failed lookup, is left to the page.
 */
export async function isMissingShopItem(pathname: string): Promise<boolean> {
  const match = ITEM_PAGE.exec(pathname);
  if (!match) return false;
  let slug: string;
  try {
    slug = decodeURIComponent(match[2]!);
  } catch {
    return false;
  }
  if (match[1] === "help") return policyFor(slug) === null;
  try {
    return !(await (match[1] === "shops" ? isPublicShopSlug(slug) : isPublicProductSlug(slug)));
  } catch (error) {
    // The page runs the same lookup and reports its own failure.
    logEvent("warn", "missing_page_check_failed", {
      code: error instanceof Error ? error.name : "unknown",
    });
    return false;
  }
}

const ACCOUNT_PAGE = /^\/(login|account|orders)\/?$/;

/**
 * Shopper account pages while accounts are switched off (DR-199): the sign-in and account pages do not
 * exist, and /orders is the order lookup. Null means "leave it to the page", which is also the answer
 * when the setting cannot be read: the page makes the same check itself.
 */
export async function accountPageWhileOff(pathname: string): Promise<"missing" | "order-access" | null> {
  const match = ACCOUNT_PAGE.exec(pathname);
  if (!match) return null;
  try {
    if ((await currentSettings()).shopperAccountsEnabled) return null;
  } catch (error) {
    logEvent("warn", "missing_page_check_failed", {
      code: error instanceof Error ? error.name : "unknown",
    });
    return null;
  }
  return match[1] === "orders" ? "order-access" : "missing";
}
