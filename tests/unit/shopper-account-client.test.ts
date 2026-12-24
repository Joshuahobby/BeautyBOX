import { afterEach, describe, expect, it, vi } from "vitest";
import { afterSignIn, maskEmail, orderNumber, signInHref, waitText } from "@/lib/shopper-account";
import { normalizeOrderReference } from "@/modules/orders/private-links";
import { api, ApiError } from "@/lib/api-client";

// Phase 2 M4a (DR-199): the small rules the account screens share.

const ORDER = "/orders/3f0c1f8e-9d5b-4c0f-8a51-0d6d5a9f1b2c";

describe("where a sign-in may lead", () => {
  it("allows the shop's own account, order, cart, checkout and product pages", () => {
    for (const path of ["/account", "/orders", ORDER, "/cart", "/checkout", "/products/matte-lip-kit"])
      expect(afterSignIn(path), path).toBe(path);
  });

  it("turns anything else into the account page", () => {
    for (const path of [
      null, undefined, "", "/", "/shop", "/staff", "/vendor", "/login", "/orders/not-an-id", ORDER + "/claim", "//evil.example",
      "/\\evil.example", "https://evil.example/account", "javascript:alert(1)", "/account?x=1", "/cart#x", "/products/a/b",
      "/products/..%2Fstaff", " /account", "/account\n",
    ])
      expect(afterSignIn(path), String(path)).toBe("/account");
  });

  it("links to the sign-in page with the page to come back to", () => {
    expect(signInHref("/cart")).toBe("/login?next=%2Fcart");
    expect(signInHref("/shop")).toBe("/login");
    expect(signInHref()).toBe("/login");
  });
});

describe("an order number", () => {
  it("is read the way the server reads it", () => {
    for (const typed of ["BB-P9J2-GX4B", "bb-p9j2-gx4b", " BBP9J2GX4B ", "bb p9j2 gx4b", "BB-P9J2 -GX4B"])
      expect(orderNumber(typed), typed).toBe(normalizeOrderReference(typed));
    expect(orderNumber("bbp9j2gx4b")).toBe("BB-P9J2-GX4B");
  });
});

describe("words", () => {
  it("masks an address so only its owner recognises it", () => {
    expect(maskEmail("alice@example.com")).toBe("a•••@example.com");
    expect(maskEmail("a@example.com")).toBe("•••@example.com");
  });

  it("says how long to wait in seconds, then in minutes", () => {
    expect(waitText(1)).toBe("1 second");
    expect(waitText(45)).toBe("45 seconds");
    expect(waitText(61)).toBe("2 minutes");
    expect(waitText(900)).toBe("15 minutes");
  });
});

describe("the API client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("passes on how long the server asks to wait", async () => {
    const answer = (headers: Record<string, string>) =>
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ code: "RATE_LIMITED", message: "Wait." }), { status: 429, headers }));
    answer({ "Retry-After": "42" });
    const refused = await api("/account/codes", { method: "POST" }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).retryAfterSeconds).toBe(42);
    answer({});
    expect(((await api("/account/codes", { method: "POST" }).catch((e: unknown) => e)) as ApiError).retryAfterSeconds).toBeUndefined();
  });
});
