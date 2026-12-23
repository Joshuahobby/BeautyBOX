import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { setAdaptersForTests } from "@/adapters/registry";
import { BandsRoutingAdapter } from "@/adapters/routing/bands";
import { POST as checkRoute } from "@/app/api/v1/delivery/check/route";
import { checkDeliveryLocation } from "@/modules/delivery/check";
import { configureKigali } from "@/modules/delivery/configure-kigali";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { operatingContext } from "@/modules/settings/settings";
import { db } from "@/server/db";
import { newCustomer, resetDatabase, seedShop } from "./harness";

// CC-31 / DR-093: the "Deliver to" picker's location check uses the same coverage
// polygon, routing adapter and limits as the checkout quote, and stores nothing.

// Points measured from Silverback Mall (-1.968846, 30.102513).
const REMERA = { lat: -1.9565, lng: 30.1115 }; // about 1.7 km: 0-2 km band
const KIMIHURURA = { lat: -1.9545, lng: 30.0865 }; // about 2.4 km: 2-4 km band
const LONDON = { lat: 51.5072, lng: -0.1276 }; // outside every coverage polygon
const KIGALI_EDGE = { lat: -1.8657, lng: 30.2584 }; // about 20.8 km, inside Kigali

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
});

async function useSilverbackOrigin() {
  await configureKigali({
    apply: true,
    expectedVersion: (await operatingContext()).settings.version,
  });
}

async function post(
  body: unknown,
  opts: { token?: string | null; origin?: string } = {},
) {
  const headers: Record<string, string> = {
    origin: opts.origin ?? process.env.APP_ORIGIN!,
    "content-type": "application/json",
  };
  if (opts.token) headers.cookie = `${GUEST_COOKIE}=${opts.token}`;
  const res = await checkRoute(
    new NextRequest(`${process.env.APP_ORIGIN}/api/v1/delivery/check`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describe("checkDeliveryLocation", () => {
  it("with the fake router: inside coverage is deliverable with the fee left to checkout", async () => {
    expect(await checkDeliveryLocation(REMERA)).toEqual({
      status: "DELIVERABLE",
      feeRwf: null,
      bandLabel: null,
    });
    expect(await checkDeliveryLocation(LONDON)).toEqual({
      status: "OUTSIDE_COVERAGE",
      feeRwf: null,
      bandLabel: null,
    });
  });

  it("with distance bands: returns the band fee, matching the checkout quote's bands", async () => {
    setAdaptersForTests({ routing: new BandsRoutingAdapter() });
    // DEMO_ORIGIN is used before configureKigali switches to Silverback Mall.
    expect(await checkDeliveryLocation(REMERA)).toEqual({
      status: "DELIVERABLE",
      feeRwf: 2500,
      bandLabel: "4-6 km",
    });
    await useSilverbackOrigin();
    expect(await checkDeliveryLocation(REMERA)).toEqual({
      status: "DELIVERABLE",
      feeRwf: 1500,
      bandLabel: "0-2 km",
    });
    expect(await checkDeliveryLocation(KIMIHURURA)).toEqual({
      status: "DELIVERABLE",
      feeRwf: 2000,
      bandLabel: "2-4 km",
    });
    expect((await checkDeliveryLocation(LONDON)).status).toBe(
      "OUTSIDE_COVERAGE",
    );
  });

  it("with distance bands: a covered pin beyond 20 km needs a staff-set fee", async () => {
    setAdaptersForTests({ routing: new BandsRoutingAdapter() });
    // The demo polygon stops short of 20 km; the real City of Kigali boundary does not.
    await useSilverbackOrigin();
    // Inside the City of Kigali, 20.8 km from Silverback Mall.
    expect(await checkDeliveryLocation(KIGALI_EDGE)).toEqual({
      status: "STAFF_REVIEW",
      feeRwf: null,
      bandLabel: null,
    });
    expect((await checkDeliveryLocation(REMERA)).feeRwf).toBe(1500);
  });
});
describe("POST /api/v1/delivery/check", () => {
  it("answers a guest, rounds the pin and stores nothing", async () => {
    setAdaptersForTests({ routing: new BandsRoutingAdapter() });
    await useSilverbackOrigin();
    const customer = await newCustomer();
    const quotesBefore = await db().deliveryQuote.count();
    const checkoutsBefore = await db().checkout.count();
    const res = await post(
      { lat: -1.95650049, lng: 30.11150049 },
      { token: customer.token },
    );
    expect(res).toEqual({
      status: 200,
      body: { status: "DELIVERABLE", feeRwf: 1500, bandLabel: "0-2 km" },
    });
    expect(await db().deliveryQuote.count()).toBe(quotesBefore);
    expect(await db().checkout.count()).toBe(checkoutsBefore);
  });

  it("refuses a missing session, another origin and a malformed pin", async () => {
    const customer = await newCustomer();
    expect((await post(REMERA, { token: null })).status).toBe(401);
    expect(
      (
        await post(REMERA, {
          token: customer.token,
          origin: "https://evil.example",
        })
      ).status,
    ).toBe(403);
    expect(
      (await post({ lat: 120, lng: 30 }, { token: customer.token })).status,
    ).toBe(422);
    expect(
      (
        await post(
          { ...REMERA, label: randomUUID() },
          { token: customer.token },
        )
      ).status,
    ).toBe(422);
  });
});
