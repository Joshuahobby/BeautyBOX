import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/server/db";
import { clearCart, getCartView, setCartLine } from "@/modules/cart/cart";
import { getCheckoutView } from "@/modules/checkout/checkout";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { DELETE } from "@/app/api/v1/cart/route";
import { LIMITS, rateLimit } from "@/server/http/rate-limit";
import {
  addToCart,
  expectDomainError,
  key,
  newCustomer,
  pay,
  PHONES,
  readyCheckout,
  resetDatabase,
  seedShop,
  startFreshRateLimitWindow,
  type Shop,
} from "./harness";

let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});

function call(
  token: string | null,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return DELETE(
    new NextRequest(process.env.APP_ORIGIN + "/api/v1/cart", {
      method: "DELETE",
      headers: {
        Origin: process.env.APP_ORIGIN!,
        "Content-Type": "application/json",
        "Idempotency-Key": key(),
        ...(token ? { Cookie: GUEST_COOKIE + "=" + token } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
}

describe("atomic clear cart", () => {
  it("clears every line, increments once, preserves stock and other visitors", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 2);
    const cart = await addToCart(customer, shop.lipBrownie.id, 1);
    const stranger = await newCustomer();
    const other = await addToCart(stranger, shop.cleanser.id, 1);
    const inventory = await db().inventoryLot.findMany({
      orderBy: { id: "asc" },
    });
    const result = await clearCart(
      customer,
      { expectedVersion: cart.version },
      key(),
    );
    expect(result.id).toBe(cart.id);
    expect(result.version).toBe(cart.version + 1);
    expect(result.lines).toEqual([]);
    expect(result.subtotalRwf).toBe(0);
    expect(result.canCheckout).toBe(false);
    expect(await getCartView(stranger)).toEqual(other);
    expect(
      await db().inventoryLot.findMany({ orderBy: { id: "asc" } }),
    ).toEqual(inventory);
  });

  it("is a no-op on an already empty cart", async () => {
    const customer = await newCustomer();
    const cart = await getCartView(customer);
    expect(
      await clearCart(customer, { expectedVersion: cart.version }, key()),
    ).toEqual(cart);
  });

  it("refuses a stale version without removing newly added items", async () => {
    const customer = await newCustomer();
    const stale = await addToCart(customer, shop.cleanser.id, 1);
    const latest = await addToCart(customer, shop.lipBrownie.id, 1);
    await expectDomainError(
      clearCart(customer, { expectedVersion: stale.version }, key()),
      "VERSION_CONFLICT",
    );
    expect(await getCartView(customer)).toEqual(latest);
  });

  it("replays a successful request without clearing items added afterwards", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    const input = { expectedVersion: cart.version };
    const idempotencyKey = key();
    const cleared = await clearCart(customer, input, idempotencyKey);
    expect(await clearCart(customer, input, idempotencyKey)).toEqual(cleared);
    const changed = await addToCart(customer, shop.lipBrownie.id, 1);
    expect(await clearCart(customer, input, idempotencyKey)).toEqual(changed);
    await expectDomainError(
      clearCart(customer, { expectedVersion: changed.version }, idempotencyKey),
      "IDEMPOTENCY_CONFLICT",
    );
  });

  it("invalidates an existing reviewed checkout and delivery quote", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    const ready = await readyCheckout(customer);
    await clearCart(customer, { expectedVersion: cart.version }, key());
    const checkout = await getCheckoutView(customer, ready.checkout.id);
    expect(checkout.state).toBe("EDITING");
    expect(checkout.quoteId).toBeNull();
    expect(checkout.revision).toBeGreaterThan(ready.checkout.revision);
    expect(
      (
        await db().deliveryQuote.findUniqueOrThrow({
          where: { id: ready.quote.id },
        })
      ).state,
    ).toBe("SUPERSEDED");
    await expectDomainError(pay(customer, ready), "VERSION_CONFLICT");
  });

  it("refuses clearing during a real unresolved fake-provider payment", async () => {
    const customer = await newCustomer();
    await addToCart(customer, shop.cleanser.id, 1);
    const ready = await readyCheckout(customer);
    await pay(customer, ready, { phone: PHONES.neverSettles });
    const pending = await getCartView(customer);
    expect(pending.paymentPending).toBe(true);
    await expectDomainError(
      clearCart(customer, { expectedVersion: pending.version }, key()),
      "PAYMENT_UNRESOLVED",
    );
    expect(await getCartView(customer)).toEqual(pending);
    expect(
      (await call(customer.token, { expectedVersion: pending.version })).status,
    ).toBe(409);
  });

  it("serializes a simultaneous quantity change and clear with no lost update", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    const results = await Promise.allSettled([
      clearCart(customer, { expectedVersion: cart.version }, key()),
      setCartLine(
        customer,
        {
          variantId: shop.cleanser.id,
          quantity: 2,
          expectedVersion: cart.version,
        },
        key(),
      ),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failure = results.find(
      (r) => r.status === "rejected",
    ) as PromiseRejectedResult;
    expect(failure.reason.code).toBe("VERSION_CONFLICT");
    expect((await getCartView(customer)).version).toBe(cart.version + 1);
  });

  it("uses the authenticated HTTP route and returns a private, versioned cart", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    const response = await call(customer.token, {
      expectedVersion: cart.version,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
    expect(response.headers.get("X-Request-Id")).toBeTruthy();
    expect((await response.json()).lines).toEqual([]);
    expect((await getCartView(customer)).lines).toEqual([]);
  });

  it("rejects unauthenticated, foreign-origin, invalid-schema and keyless requests", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    const body = { expectedVersion: cart.version };
    expect((await call(null, body)).status).toBe(401);
    expect(
      (await call(customer.token, body, { Origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await call(customer.token, { ...body, cartId: cart.id })).status,
    ).toBe(422);
    expect((await call(customer.token, { expectedVersion: -1 })).status).toBe(
      422,
    );
    expect(
      (await call(customer.token, body, { "Idempotency-Key": "" })).status,
    ).toBe(400);
    expect(await getCartView(customer)).toEqual(cart);
  });

  it("enforces the same per-visitor mutation rate limit as line changes", async () => {
    const customer = await newCustomer();
    const cart = await addToCart(customer, shop.cleanser.id, 1);
    startFreshRateLimitWindow();
    for (let i = 0; i < LIMITS.cart.limit; i++)
      await rateLimit("cart", customer.id);
    const response = await call(customer.token, {
      expectedVersion: cart.version,
    });
    expect(response.status).toBe(429);
    expect(Number(response.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await getCartView(customer)).toEqual(cart);
  });
});
