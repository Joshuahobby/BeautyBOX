import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { now } from "@/modules/shared/clock";
import { createOffers } from "@/modules/catalog/offers";
import { applySeasonOffers, planSeasonOffers, seasonOffersStaff } from "@/modules/catalog/season-offers";
import { key, resetDatabase, seedShop } from "./harness";

// DR-074: the real season offers are planned from the published real catalogue, created
// through createOffers (validated and audited), and never repeated or forced over another offer.

// Next year's season, before Black Friday, so every window is still ahead whatever today is.
const at = new Date(Date.UTC(now().getUTCFullYear() + 1, 10, 20, 10));

const plan = {
  "black-friday": { "test-cleanser": 20, "test-lip": 10, "no-such-product": 10, "draft-item": 10, "last-unit-serum": 15 },
  "12-days-1": { "test-cleanser": 15 },
};

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  // The test shop's products are synthetic; make three of them "real" for the plan.
  await db().product.updateMany({
    where: { slug: { in: ["test-cleanser", "test-lip", "draft-item"] } },
    data: { dataOrigin: "VERIFIED" },
  });
  await db().staffMember.create({
    data: { authUserId: randomUUID(), email: "season-admin@example.test", displayName: "Season Admin", role: "ADMIN" },
  });
});

describe("real season offers", () => {
  it("are planned with their prices, and only published real products qualify", async () => {
    const lines = await planSeasonOffers(plan, at);
    const status = Object.fromEntries(lines.map((l) => [`${l.window.key} ${l.slug}`, l.status]));
    expect(status).toEqual({
      "black-friday test-cleanser": "NEW",
      "black-friday test-lip": "NEW",
      "black-friday no-such-product": "NOT_FOUND",
      "black-friday draft-item": "NOT_REAL", // not published
      "black-friday last-unit-serum": "NOT_REAL", // synthetic
      "12-days-1 test-cleanser": "NEW",
    });
    const cleanser = lines.find((l) => l.slug === "test-cleanser" && l.window.key === "black-friday")!;
    expect(cleanser).toMatchObject({ regularRwf: 15000, offerRwf: 12000, percentOff: 20 });
    expect(await db().offer.count()).toBe(0); // planning writes nothing
  });

  it("are created once, audited, and left alone when another offer is in the way", async () => {
    // A staff offer already covers part of Black Friday for the lip.
    const staff = await seasonOffersStaff();
    const lip = await db().product.findUniqueOrThrow({ where: { slug: "test-lip" } });
    const bf = (await planSeasonOffers(plan, at)).find((l) => l.window.key === "black-friday")!.window;
    await createOffers(
      staff,
      { productIds: [lip.id], campaign: "Staff offer", percentOff: 5, startsAt: bf.startsAt.toISOString(), endsAt: new Date(bf.startsAt.getTime() + 3600_000).toISOString() },
      key(),
      null,
    );

    const lines = await planSeasonOffers(plan, at);
    expect(lines.find((l) => l.slug === "test-lip")).toMatchObject({ status: "OVERLAPS", note: "Staff offer" });
    expect(await applySeasonOffers(staff, lines)).toEqual({ created: 2 });
    const made = await db().offer.findMany({ where: { campaign: { not: "Staff offer" } }, orderBy: { startsAt: "asc" } });
    expect(made.map((o) => [o.campaign, o.percentOff, o.dataOrigin, o.createdBy])).toEqual([
      ["Black Friday Weekend", 20, "VERIFIED", staff.staffId],
      ["12 Days of Beauty · Day 1", 15, "VERIFIED", staff.staffId],
    ]);
    expect(await db().auditEvent.count({ where: { entityType: "offer", action: "OFFER_CREATED" } })).toBe(3);

    // Running it again changes nothing.
    const again = await planSeasonOffers(plan, at);
    expect(again.filter((l) => l.status === "NEW")).toHaveLength(0);
    expect(again.filter((l) => l.status === "EXISTS")).toHaveLength(2);
    expect(await applySeasonOffers(staff, again)).toEqual({ created: 0 });
  });

  it("skip windows already over and need one named staff member", async () => {
    const afterBf = new Date(Date.UTC(now().getUTCFullYear() + 1, 11, 1, 10)); // 1 Dec
    expect((await planSeasonOffers(plan, afterBf)).map((l) => l.window.key)).toEqual(["12-days-1"]);
    await db().staffMember.create({
      data: { authUserId: randomUUID(), email: "second-admin@example.test", displayName: "Second Admin", role: "ADMIN" },
    });
    await expect(seasonOffersStaff()).rejects.toThrow(/exactly one active ADMIN, found 2/);
    expect((await seasonOffersStaff("Season-Admin@example.test")).displayName).toBe("Season Admin");
  });
});
