import { beforeEach, describe, expect, it, vi } from "vitest";

const isPublicProductSlug = vi.fn<(slug: string) => Promise<boolean>>();
vi.mock("@/modules/catalog/catalog", () => ({
  isPublicProductSlug: (slug: string) => isPublicProductSlug(slug),
}));

const isPublicShopSlug = vi.fn<(slug: string) => Promise<boolean>>();
vi.mock("@/modules/shops/shops", () => ({
  isPublicShopSlug: (slug: string) => isPublicShopSlug(slug),
}));

const currentSettings = vi.fn<() => Promise<{ shopperAccountsEnabled: boolean }>>();
vi.mock("@/modules/settings/settings", () => ({
  currentSettings: () => currentSettings(),
}));

const { isDocumentRequest, isMissingShopItem, accountPageWhileOff } = await import(
  "@/server/missing-page"
);

beforeEach(() => {
  isPublicProductSlug.mockReset();
  isPublicShopSlug.mockReset();
  currentSettings.mockReset();
});

describe("isDocumentRequest", () => {
  it("accepts a browser page load and refuses router fetches and prefetches", () => {
    const page = new Headers({ "sec-fetch-dest": "document", accept: "*/*" });
    expect(isDocumentRequest(page, "GET")).toBe(true);
    expect(isDocumentRequest(page, "HEAD")).toBe(true);
    expect(isDocumentRequest(page, "POST")).toBe(false);
    const routerFetch = new Headers({ "sec-fetch-dest": "empty", accept: "text/html" });
    expect(isDocumentRequest(routerFetch, "GET")).toBe(false);
  });

  it("falls back to Accept for crawlers that send no fetch metadata", () => {
    expect(isDocumentRequest(new Headers({ accept: "text/html,*/*;q=0.8" }), "GET")).toBe(true);
    expect(isDocumentRequest(new Headers({ accept: "*/*" }), "GET")).toBe(false);
    expect(isDocumentRequest(new Headers(), "GET")).toBe(false);
  });
});

describe("isMissingShopItem", () => {
  it("looks up product slugs, decoded, and reports only a known miss", async () => {
    isPublicProductSlug.mockResolvedValueOnce(false);
    expect(await isMissingShopItem("/products/cr%C3%A8me-x")).toBe(true);
    expect(isPublicProductSlug).toHaveBeenCalledWith("crème-x");
    isPublicProductSlug.mockResolvedValueOnce(true);
    expect(await isMissingShopItem("/products/real-one/")).toBe(false);
  });

  it("leaves the page to decide when the lookup fails or the address is malformed", async () => {
    isPublicProductSlug.mockRejectedValueOnce(new Error("database down"));
    expect(await isMissingShopItem("/products/any")).toBe(false);
    expect(await isMissingShopItem("/products/%E0%A4%A")).toBe(false);
    expect(isPublicProductSlug).toHaveBeenCalledTimes(1);
  });

  it("checks help topics against the policy list, ignoring inherited names", async () => {
    expect(await isMissingShopItem("/help/terms")).toBe(false);
    expect(await isMissingShopItem("/help/missing-topic")).toBe(true);
    expect(await isMissingShopItem("/help/constructor")).toBe(true);
    expect(isPublicProductSlug).not.toHaveBeenCalled();
  });

  it("looks up shop slugs and reports a hidden or unknown shop as a miss (DR-189)", async () => {
    isPublicShopSlug.mockResolvedValueOnce(false);
    expect(await isMissingShopItem("/shops/hidden-shop")).toBe(true);
    expect(isPublicShopSlug).toHaveBeenCalledWith("hidden-shop");
    // An open shop, or one its owner has paused, still has a page.
    isPublicShopSlug.mockResolvedValueOnce(true);
    expect(await isMissingShopItem("/shops/open-shop/")).toBe(false);
    isPublicShopSlug.mockRejectedValueOnce(new Error("database down"));
    expect(await isMissingShopItem("/shops/any")).toBe(false);
    expect(isPublicProductSlug).not.toHaveBeenCalled();
  });

  it("ignores every other address", async () => {
    for (const path of ["/", "/shop", "/shops", "/shops/a/b", "/help", "/products", "/products/a/b", "/staff/orders/x"])
      expect(await isMissingShopItem(path)).toBe(false);
    expect(isPublicProductSlug).not.toHaveBeenCalled();
    expect(isPublicShopSlug).not.toHaveBeenCalled();
  });
});

describe("accountPageWhileOff (DR-199)", () => {
  it("answers 404 for the account pages and sends /orders to the order lookup while accounts are off", async () => {
    currentSettings.mockResolvedValue({ shopperAccountsEnabled: false });
    expect(await accountPageWhileOff("/login")).toBe("missing");
    expect(await accountPageWhileOff("/account/")).toBe("missing");
    expect(await accountPageWhileOff("/orders")).toBe("order-access");
  });

  it("leaves the pages alone while accounts are on, or when the setting cannot be read", async () => {
    currentSettings.mockResolvedValueOnce({ shopperAccountsEnabled: true });
    expect(await accountPageWhileOff("/login")).toBeNull();
    currentSettings.mockRejectedValueOnce(new Error("database down"));
    expect(await accountPageWhileOff("/account")).toBeNull();
  });

  it("never reads the setting for another address, an order's own page included", async () => {
    for (const path of ["/", "/cart", "/checkout", "/orders/123", "/login/google/callback", "/accounts"])
      expect(await accountPageWhileOff(path), path).toBeNull();
    expect(currentSettings).not.toHaveBeenCalled();
  });
});
