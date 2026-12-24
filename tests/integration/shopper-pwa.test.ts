import { randomUUID, randomBytes, createECDH } from "node:crypto";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { db, transaction } from "@/server/db";
import { sha256Hex } from "@/server/crypto";
import { getSettings, updateSettings } from "@/modules/settings/admin";
import * as mobile from "@/modules/settings/mobile";
import * as delivery from "@/adapters/push/web";
import { mobileOff, type MobileFlags } from "@/pwa/config";
import { getCartView, syncCartLine } from "@/modules/cart/cart";
import { enroll, unsubscribe, queueAlerts } from "@/modules/notifications/push";
import { ORDER_SESSION_TTL_SECONDS, revokeOrderAccess } from "@/modules/orders/private-links";
import { now } from "@/modules/shared/clock";
import { applyOrderCommand } from "@/modules/fulfillment/commands";
import { POST as recover } from "@/app/api/v1/mobile-app/payment/route";
import { account } from "./account-order-helpers";
import { setShopperAccountsForTests } from "./customer-helpers";
import {
  addToCart,
  advanceSeconds,
  drainJobs,
  expectDomainError,
  key,
  newCustomer,
  pay,
  readyCheckout,
  resetDatabase,
  seedShop,
  settleAndDrain,
  type Shop,
} from "./harness";

let shop: Shop;
beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
});
afterEach(() => vi.restoreAllMocks());

async function admin() {
  const authUserId = randomUUID();
  const staff = await db().staffMember.create({
    data: {
      authUserId,
      email: authUserId + "@example.test",
      displayName: "App test",
      role: "ADMIN",
    },
  });
  return { ...staff, staffId: staff.id };
}
async function configure(flags: Partial<MobileFlags>) {
  const staff = await admin();
  const current = await getSettings(staff);
  return updateSettings(
    staff,
    {
      expectedVersion: current.version,
      settings: { ...current, ...flags },
      reason: "Isolated shopper PWA verification",
    },
    key(),
    null,
  );
}
function fakePush() {
  // Synthetic only. Neither a real subscription nor a provider connection.
  vi.spyOn(mobile, "vapid").mockReturnValue({
    publicKey: "simulated",
    privateKey: "simulated",
    subject: "mailto:test@example.test",
  });
  return vi.spyOn(delivery, "sendAlert").mockResolvedValue(true);
}
async function order() {
  const guest = await newCustomer();
  await addToCart(guest, shop.cleanser.id, 1);
  const intent = key();
  const payment = await pay(guest, await readyCheckout(guest), {
    idempotencyKey: intent,
  });
  const attempt = await db().paymentAttempt.findUniqueOrThrow({
    where: { id: payment.attemptId },
  });
  const sub = {
    endpoint: "https://web.push.apple.com/" + randomUUID(),
    keys: {
      auth: randomBytes(16).toString("base64url"),
      p256dh: createECDH("prime256v1").generateKeys().toString("base64url"),
    },
  };
  const input = {
    orderId: attempt.orderId,
    subscription: sub,
    locale: "fr" as const,
  };
  const viewer = { guestSession: guest, orderSessionTokens: [], customer: null };
  return { guest, viewer, intent, attempt, input };
}

describe("Shopper PWA settings, sync and recovery", () => {
  it("defaults off and audits independent switches without changing the sale flow", async () => {
    const initial = await getSettings(await admin());
    expect(initial).toMatchObject(mobileOff);
    const changed = await configure({
      pwaInstall: true,
      pwaCart: true,
      pwaPush: true,
    });
    expect(changed).toMatchObject({
      pwaCart: true,
      pwaBrowse: false,
      pwaInstall: true,
      pwaRecovery: false,
      pwaPush: true,
      checkoutEnabled: initial.checkoutEnabled,
      notificationsEnabled: initial.notificationsEnabled,
    });
    expect((await mobile.shopperConfig()).pushKey).toBeNull();
    expect((await mobile.shopperConfig()).pwaPush).toBe(false);
    const log = await db().auditEvent.findFirst({
      where: { action: "SETTINGS_UPDATED" },
    });
    expect(log?.afterSummary).toMatchObject({
      pwaInstall: true,
      pwaCart: true,
    });
  });
  it("rejects foreign carts, paused sync and payment locks, and replays exact quantities once", async () => {
    const guest = await newCustomer();
    const cart = await getCartView(guest);
    const input = {
      cartId: cart.id,
      expectedVersion: cart.version,
      variantId: shop.cleanser.id,
      seenPrice: 15000,
      quantity: 2,
    };
    await expectDomainError(
      syncCartLine(guest, input, key()),
      "ACTION_NOT_ALLOWED",
    );
    await configure({ pwaCart: true });
    await expectDomainError(
      syncCartLine(await newCustomer(), input, key()),
      "VERSION_CONFLICT",
    );
    const id = key();
    const both = await Promise.all([
      syncCartLine(guest, input, id),
      syncCartLine(guest, input, id),
    ]);
    for (const result of both)
      expect(result.cart).toMatchObject({
        version: cart.version + 1,
        lines: [{ quantity: 2 }],
      });
    await expectDomainError(
      syncCartLine(guest, { ...input, quantity: 3 }, id),
      "IDEMPOTENCY_CONFLICT",
    );
    await expectDomainError(
      syncCartLine(guest, { ...input, quantity: 3 }, key()),
      "VERSION_CONFLICT",
    );
    await pay(guest, await readyCheckout(guest));
    await expectDomainError(
      syncCartLine(
        guest,
        { ...input, expectedVersion: cart.version + 1, quantity: 0 },
        key(),
      ),
      "PAYMENT_UNRESOLVED",
    );
  });
  it("keeps price and stock corrections uncommitted until explicitly resolved", async () => {
    await configure({ pwaCart: true });
    const guest = await newCustomer();
    const cart = await getCartView(guest);
    const input = {
      cartId: cart.id,
      expectedVersion: cart.version,
      variantId: shop.last.id,
      seenPrice: 15000,
      quantity: 2,
    };
    expect((await syncCartLine(guest, input, key())).review).toEqual({
      reason: "stock",
      available: 1,
      remote: 0,
    });
    expect(
      (await syncCartLine(guest, { ...input, quantity: 1 }, key())).review,
    ).toEqual({ reason: "price", price: 20000, remote: 0 });
    expect((await getCartView(guest)).version).toBe(cart.version);
    expect(
      (
        await syncCartLine(
          guest,
          { ...input, quantity: 1, seenPrice: 20000 },
          key(),
        )
      ).cart.lines[0]?.quantity,
    ).toBe(1);
  });
  it("seals only a guest's explicitly abandoned unsent request and rejects a late arrival", async () => {
    await configure({ pwaRecovery: true });
    const guest = await newCustomer();
    await addToCart(guest, shop.cleanser.id, 1);
    const ready = await readyCheckout(guest);
    const intent = key();
    const origin = process.env.APP_ORIGIN!;
    const check = (token: string, closeIfMissingFor?: string) =>
      recover(
        new NextRequest(origin + "/api/v1/mobile-app/payment", {
          method: "POST",
          headers: {
            origin,
            cookie: "bb_guest=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            digest: sha256Hex(intent),
            closeIfMissingFor,
          }),
        }),
        { params: Promise.resolve({}) },
      );
    expect((await check(guest.token)).status).toBe(404);
    expect(
      (await check((await newCustomer()).token, ready.checkout.id)).status,
    ).toBe(404);
    expect(
      await db().idempotencyRecord.count({
        where: { keyHash: sha256Hex(intent) },
      }),
    ).toBe(0);
    for (let i = 0; i < 2; i++)
      expect(
        await (await check(guest.token, ready.checkout.id)).json(),
      ).toEqual({ attemptId: null, state: "NOT_STARTED" });
    await expectDomainError(
      pay(guest, ready, { idempotencyKey: intent }),
      "IDEMPOTENCY_CONFLICT",
    );
    expect(await db().paymentAttempt.count()).toBe(0);
    await pay(guest, ready, { idempotencyKey: key() });
    expect(await db().paymentAttempt.count()).toBe(1);
  });

  it("looks up the exact lost payment response for the authorized guest only", async () => {
    await configure({ pwaRecovery: true });
    const { guest, intent, attempt } = await order();
    const origin = process.env.APP_ORIGIN!;
    const lookup = (token: string) =>
      recover(
        new NextRequest(origin + "/api/v1/mobile-app/payment", {
          method: "POST",
          headers: {
            origin,
            cookie: "bb_guest=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ digest: sha256Hex(intent) }),
        }),
        { params: Promise.resolve({}) },
      );
    expect((await lookup((await newCustomer()).token)).status).toBe(404);
    const response = await lookup(guest.token);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      attemptId: attempt.id,
      state: "CREATED",
    });
    await drainJobs();
    await settleAndDrain();
    expect(await (await lookup(guest.token)).json()).toEqual({
      attemptId: attempt.id,
      state: "SUCCEEDED",
    });
    expect(await db().paymentAttempt.count()).toBe(1);
    await transaction((tx) => revokeOrderAccess(tx, attempt.orderId));
    expect((await lookup(guest.token)).status).toBe(404);
  });
});
describe("Opt-in order alerts", () => {
  it("ends alerts switched on through an account no later than those of a private link", async () => {
    fakePush();
    await configure({ pwaPush: true });
    const { input } = await order();
    await setShopperAccountsForTests(true);
    const { customer } = await account();
    await db().orderClaim.create({ data: { orderId: input.orderId, customerId: customer.customerId, proof: "CHECKOUT" } });
    const viewer = { guestSession: null, orderSessionTokens: [], customer };
    const limit = () => now().getTime() + ORDER_SESSION_TTL_SECONDS * 1000;
    const from = limit();
    await enroll(viewer, input);
    const { expiresAt } = await db().pushEnrollment.findFirstOrThrow();
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(from);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(limit());
    // An account session that ends sooner ends them sooner.
    const soon = new Date(now().getTime() + 60_000);
    await db().customerSession.update({ where: { id: customer.sessionId }, data: { expiresAt: soon } });
    await enroll(viewer, input);
    expect((await db().pushEnrollment.findFirstOrThrow()).expiresAt).toEqual(soon);
  });
  it("encrypts subscriptions, checks private access, and sends only the selected five event types", async () => {
    const send = fakePush();
    await configure({ pwaPush: true });
    const { viewer, input, attempt } = await order();
    await expectDomainError(
      enroll(
        { guestSession: await newCustomer(), orderSessionTokens: [], customer: null },
        input,
      ),
      "NOT_FOUND",
    );
    await enroll(viewer, input);
    await enroll(viewer, input);
    const saved = await db().pushEnrollment.findMany();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.subscription).not.toContain(input.subscription.endpoint);
    await drainJobs();
    await settleAndDrain();
    expect(send).toHaveBeenCalledTimes(2);
    const payloads = () => send.mock.calls.map((c) => JSON.parse(c[1]));
    expect(payloads()).toEqual(
      expect.arrayContaining([
        { orderId: attempt.orderId, kind: "PAYMENT", lang: "fr" },
        { orderId: attempt.orderId, kind: "CONFIRMED", lang: "fr" },
      ]),
    );
    await transaction((tx) =>
      queueAlerts(tx, attempt.orderId, "PAYMENT", "CONFIRMED"),
    );
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(2);
    const staff = await admin();
    const reason = "PWA test delivery";
    for (const command of [
      { action: "START_PREPARATION" },
      { action: "ASSIGN_RIDER", riderReference: "test-rider" },
      {
        action: "HAND_OVER",
        riderReference: "test-rider",
        occurredAt: new Date().toISOString(),
      },
      {
        action: "CONFIRM_DELIVERY",
        confirmationReference: "test",
        occurredAt: new Date().toISOString(),
      },
    ] as const) {
      const current = await db().order.findUniqueOrThrow({
        where: { id: attempt.orderId },
      });
      await applyOrderCommand(
        staff,
        current.id,
        { ...command, expectedVersion: current.version, reason },
        key(),
        null,
      );
      await drainJobs();
    }
    expect(
      payloads()
        .slice(2)
        .map((p) => p.kind),
    ).toEqual(["DISPATCHED", "DELIVERED"]);
    expect((await db().pushEnrollment.findFirst())?.subscription).toBeNull();
    await expectDomainError(enroll(viewer, input), "ACTION_NOT_ALLOWED");
  });
  it("stops a revoked subscription and lets a guest withdraw after their session expires", async () => {
    const send = fakePush();
    await configure({ pwaPush: true });
    const { viewer, input } = await order();
    await enroll(viewer, input);
    await transaction((tx) => revokeOrderAccess(tx, input.orderId));
    expect((await db().pushEnrollment.findFirst())?.subscription).toBeNull();
    await drainJobs();
    await settleAndDrain();
    expect(send).not.toHaveBeenCalled();
    const second = await order();
    await enroll(second.viewer, second.input);
    await unsubscribe(second.input.subscription);
    expect(
      await db().pushEnrollment.count({
        where: { subscription: { not: null } },
      }),
    ).toBe(0);
  });
  it("cancels a pending order, closes enrollment and never retries an unknown result", async () => {
    const send = fakePush().mockRejectedValue(new Error("no response"));
    await configure({ pwaPush: true });
    const { viewer, input } = await order();
    await enroll(viewer, input);
    const current = await db().order.findUniqueOrThrow({
      where: { id: input.orderId },
    });
    await applyOrderCommand(
      await admin(),
      current.id,
      {
        action: "CANCEL",
        reason: "Synthetic cancellation",
        expectedVersion: current.version,
      },
      key(),
      null,
    );
    await drainJobs();
    advanceSeconds(300);
    await drainJobs();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db().pushDelivery.findFirst())?.state).toBe("UNKNOWN");
    expect((await db().pushEnrollment.findFirst())?.subscription).toBeNull();
  });
  it("limits definite failures to three attempts with no impact on the paid order", async () => {
    const send = fakePush().mockRejectedValue({ statusCode: 503 });
    await configure({ pwaPush: true });
    const { viewer, input } = await order();
    await enroll(viewer, input);
    await drainJobs();
    await settleAndDrain();
    for (let i = 0; i < 4; i++) {
      advanceSeconds(90);
      await drainJobs();
    }
    expect(send).toHaveBeenCalledTimes(6);
    expect(
      (await db().order.findUniqueOrThrow({ where: { id: input.orderId } }))
        .state,
    ).toBe("PAID");
    expect(await db().pushDelivery.count({ where: { state: "STOPPED" } })).toBe(
      2,
    );
  });
});
