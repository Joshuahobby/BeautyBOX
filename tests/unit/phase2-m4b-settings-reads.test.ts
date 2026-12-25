import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ShopPage from "@/app/(shop)/shops/[slug]/page";
import StaffWorkspaceLayout from "@/app/staff/(workspace)/layout";

// Phase 2 M4b Task 8A: the review switch costs no page a settings query of its own.

const { currentSettings, listShopReviews, shell, state } = vi.hoisted(() => ({
  currentSettings: vi.fn(),
  listShopReviews: vi.fn(async () => ({ ratingCount: 0, ratingAverage: null, items: [], nextCursor: null })),
  shell: vi.fn((_props: { hidden: readonly string[] }) => null),
  state: { role: "ADMIN" },
}));
vi.mock("@/modules/settings/settings", () => ({ currentSettings }));
vi.mock("@/modules/returns/requests", () => ({ showsReturns: async () => true }));
vi.mock("@/modules/reviews/public", () => ({ listShopReviews }));
vi.mock("@/modules/catalog/catalog", () => ({ listProducts: async () => ({ items: [], nextCursor: null }) }));
vi.mock("@/modules/shops/shops", () => ({
  getPublicShopSummary: async () => ({
    kind: "SHOP",
    shop: {
      slug: "kigali-glow", name: "Kigali Glow", isFirstParty: false, neighborhood: null, bio: null, logoUrl: null, bannerUrl: null,
      ratingCount: 12, ratingAverage: 4.6, productCount: 0, openNow: true, nextOpenLabel: null, hours: null,
    },
  }),
}));
vi.mock("@/server/env", () => ({ serverEnv: () => ({ APP_ORIGIN: "https://example.test" }) }));
vi.mock("next/navigation", () => ({ notFound: vi.fn(), redirect: vi.fn(), useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("@/modules/staff/identity", () => ({ resolveStaff: vi.fn() }));
vi.mock("@/server/staff-page", async (original) => ({
  ...(await original<typeof import("@/server/staff-page")>()),
  currentStaffState: async () => ({ kind: "OK", staff: { role: state.role } }),
}));
vi.mock("@/components/staff/StaffShell", () => ({ StaffShell: shell }));
vi.mock("@/components/staff/StaffClient", () => ({ SignOutButton: () => null }));

const textOf = (element: ReactElement) => renderToStaticMarkup(element).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

beforeEach(() => {
  vi.clearAllMocks();
  currentSettings.mockResolvedValue({ marketplaceEnabled: true, reviewsEnabled: true });
});

describe("the staff frame", () => {
  const draw = async (role: string) => {
    state.role = role;
    renderToStaticMarkup(await StaffWorkspaceLayout({ children: null }));
    return !shell.mock.lastCall![0].hidden.includes("/staff/reviews");
  };
  it("reads the switch only for staff who check reviews", async () => {
    expect(await draw("FINANCE")).toBe(false);
    expect(currentSettings).not.toHaveBeenCalled();
    for (const role of ["ADMIN", "OPERATIONS", "SUPPORT"]) expect(await draw(role), role).toBe(true);
  });

  it("counts settings that cannot be read as off", async () => {
    currentSettings.mockRejectedValue(new Error("synthetic"));
    expect(await draw("ADMIN")).toBe(false);
  });
});

describe("a shop's page", () => {
  const draw = async () => textOf(await ShopPage({ params: Promise.resolve({ slug: "kigali-glow" }), searchParams: Promise.resolve({}) }));
  it("takes the switch from the settings it has read already", async () => {
    expect(await draw()).toContain("Reviews of Kigali Glow");
    expect(currentSettings).toHaveBeenCalledTimes(1);
    currentSettings.mockResolvedValue({ marketplaceEnabled: true, reviewsEnabled: false });
    expect(await draw()).not.toContain("Reviews of");
    expect(listShopReviews).toHaveBeenCalledTimes(1);
  });

  it("says the shop's rating in words", async () => {
    expect(await draw()).toContain("4.6 out of 5 stars from 12 customers");
  });
});
