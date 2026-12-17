import "server-only";
import { policyFor } from "@/content/policies";
import { isPublicProductSlug } from "@/modules/catalog/catalog";
import { logEvent } from "./log";

// The shop's loading screens start streaming before a product or help page knows whether its
// item exists, which fixes the status at 200 (Next.js "Status codes"). The proxy asks here
// first, so a page load of a missing item can be answered with a real 404 instead.

const ITEM_PAGE = /^\/(products|help)\/([^/]+)\/?$/;

/** A browser or crawler loading the page itself, not a router fetch or prefetch. */
export function isDocumentRequest(headers: Headers, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;
  const dest = headers.get("sec-fetch-dest");
  if (dest) return dest === "document";
  return (headers.get("accept") ?? "").includes("text/html");
}

/**
 * True only when the address names a product or help topic that is known not to exist.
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
    return !(await isPublicProductSlug(slug));
  } catch (error) {
    // The page runs the same lookup and reports its own failure.
    logEvent("warn", "missing_page_check_failed", {
      code: error instanceof Error ? error.name : "unknown",
    });
    return false;
  }
}
