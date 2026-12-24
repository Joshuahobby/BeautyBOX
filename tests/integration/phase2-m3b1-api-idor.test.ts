import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakePaymentAdapter } from "@/adapters/payments/fake";
import type { RefundStatus } from "@/adapters/payments/types";
import { setAdaptersForTests } from "@/adapters/registry";
import * as vendorOrdersRoute from "@/app/api/v1/vendor/orders/route";
import * as vendorOrderRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/route";
import * as vendorAcceptRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/accept/route";
import * as vendorReadyRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/ready/route";
import * as vendorPickupRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/pickup-code/route";
import * as vendorCancelRoute from "@/app/api/v1/vendor/orders/[vendorOrderId]/cancel/route";
import * as choiceRoute from "@/app/api/v1/orders/[orderId]/choice/route";
import * as payoutsRoute from "@/app/api/v1/staff/payouts/route";
import * as payoutApproveRoute from "@/app/api/v1/staff/payouts/[payoutId]/approve/route";
import * as payoutResolveRoute from "@/app/api/v1/staff/payouts/[payoutId]/resolve/route";
import * as mismatchRoute from "@/app/api/v1/staff/refunds/[refundId]/mismatch/route";
import * as destinationVerifyRoute from "@/app/api/v1/staff/vendors/[sellerId]/payout-destination/verify/route";
import * as visibilityRoute from "@/app/api/v1/staff/vendors/[sellerId]/visibility/route";
import * as stopOverrideRoute from "@/app/api/v1/staff/orders/[orderId]/stops/override/route";
import * as dispatchBriefRoute from "@/app/api/v1/staff/orders/[orderId]/dispatch-brief/route";
import * as splitRoute from "@/app/api/v1/staff/orders/[orderId]/split/route";
import * as heldAtHubRoute from "@/app/api/v1/staff/orders/[orderId]/held-at-hub/route";
import * as complaintHoldRoute from "@/app/api/v1/staff/orders/[orderId]/complaint-hold/route";
import * as cancelSuspendedRoute from "@/app/api/v1/staff/orders/[orderId]/cancel-suspended-slice/route";
import * as commandsRoute from "@/app/api/v1/staff/orders/[orderId]/commands/route";
import { ensurePrimaryFulfillment } from "@/modules/fulfillment/primary";
import { orderCookieName } from "@/modules/orders/access";
import { SHOPPER_CHOICE_RESPONDED } from "@/modules/orders/choice";
import { exchangePrivateLink, issuePrivateLink, revokeOrderAccess } from "@/modules/orders/private-links";
import { MAX_PICKUP_CODE_ATTEMPTS, decryptPickupCode, formatSpacedPickupCode } from "@/modules/fulfillment/pickup-code";
import { ensureStopsForOrder } from "@/modules/fulfillment/stops";
import { postDeliveryEarnings } from "@/modules/ledger/earnings";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { GUEST_COOKIE } from "@/modules/session/guest-session";
import { now } from "@/modules/shared/clock";
import { lockOrderAggregate, setCommandTimeouts } from "@/modules/shared/locks";
import type { StaffRole } from "@/modules/staff/capabilities";
import { encryptField, hashToken } from "@/server/crypto";
import { db, transaction } from "@/server/db";
import { advanceSeconds, drainJobs, key, newCustomer, resetDatabase, seedShop, settleAndDrain } from "./harness";
import { approvedVendor, call, seedThirdPartyOrder, staffIdentity, tokenKey, type CallOptions, type ThirdPartySellerSeed } from "./vendor-helpers";

// Phase 2 M3b-1 Task 8 (contract CC-54): the marketplace engine over HTTP.
//
// Every request goes through the real Next route handler against the real test database. Each
// response is checked three ways on the way out: it is never cached (private, no-store), it matches
// the published contract for its operation and status (additionalProperties enforced), and, for a
// shop, it leaks nothing of the shopper's order.
//
// Two tenants: a shop that sends another shop's ids is answered exactly like one that sends ids
// that do not exist (404), and nothing of the other shop's changes.

type Json = Record<string, unknown>;
type Ids = { orderId: string; vendorOrderId: string; payoutId: string; refundId: string; sellerId: string; fulfillmentId: string };
type RouteCase = {
  /** The contract path template. */
  template: string;
  method: "GET" | "POST";
  handler: unknown;
  params: (ids: Ids) => Record<string, string>;
  /** A body the schema accepts. */
  body?: (ids: Ids) => Json;
  persona: "vendor" | "staff" | "shopper-or-staff";
  /** Staff roles the route lets in, and roles it must refuse with 403. */
  allowed: StaffRole[];
  denied: StaffRole[];
};

const reason = "Checked with the shop";
const one = (name: keyof Ids) => (ids: Ids) => ({ [name]: ids[name] });
const OPS: Pick<RouteCase, "persona" | "allowed" | "denied"> = { persona: "staff", allowed: ["ADMIN", "OPERATIONS"], denied: ["FINANCE", "SUPPORT"] };
const FIN: Pick<RouteCase, "persona" | "allowed" | "denied"> = { persona: "staff", allowed: ["ADMIN", "FINANCE"], denied: ["OPERATIONS", "SUPPORT"] };
const SHOP: Pick<RouteCase, "persona" | "allowed" | "denied"> = { persona: "vendor", allowed: [], denied: [] };

const R = {
  vendorList: { template: "/vendor/orders", method: "GET", handler: vendorOrdersRoute.GET, params: () => ({}), ...SHOP },
  vendorDetail: { template: "/vendor/orders/{vendorOrderId}", method: "GET", handler: vendorOrderRoute.GET, params: one("vendorOrderId"), ...SHOP },
  vendorAccept: {
    template: "/vendor/orders/{vendorOrderId}/accept", method: "POST", handler: vendorAcceptRoute.POST, params: one("vendorOrderId"),
    body: () => ({ expectedOrderVersion: 1 }), ...SHOP,
  },
  vendorReady: {
    template: "/vendor/orders/{vendorOrderId}/ready", method: "POST", handler: vendorReadyRoute.POST, params: one("vendorOrderId"),
    body: () => ({ expectedOrderVersion: 1 }), ...SHOP,
  },
  vendorPickup: {
    template: "/vendor/orders/{vendorOrderId}/pickup-code", method: "POST", handler: vendorPickupRoute.POST, params: one("vendorOrderId"),
    body: () => ({ code: "0000" }), ...SHOP,
  },
  vendorCancel: {
    template: "/vendor/orders/{vendorOrderId}/cancel", method: "POST", handler: vendorCancelRoute.POST, params: one("vendorOrderId"),
    body: () => ({ expectedOrderVersion: 1, reason: "Out of stock" }), ...SHOP,
  },
  choice: {
    template: "/orders/{orderId}/choice", method: "POST", handler: choiceRoute.POST, params: one("orderId"),
    body: () => ({ expectedVersion: 1, choice: "DELIVER_REMAINING" }), persona: "shopper-or-staff", allowed: ["ADMIN", "OPERATIONS"], denied: ["FINANCE", "SUPPORT"],
  },
  payoutList: { template: "/staff/payouts", method: "GET", handler: payoutsRoute.GET, params: () => ({}), ...FIN },
  payoutReserve: { template: "/staff/payouts", method: "POST", handler: payoutsRoute.POST, params: () => ({}), body: (ids) => ({ sellerId: ids.sellerId }), ...FIN },
  payoutApprove: {
    template: "/staff/payouts/{payoutId}/approve", method: "POST", handler: payoutApproveRoute.POST, params: one("payoutId"),
    body: () => ({ expectedVersion: 1 }), ...FIN,
  },
  payoutResolve: {
    template: "/staff/payouts/{payoutId}/resolve", method: "POST", handler: payoutResolveRoute.POST, params: one("payoutId"),
    body: () => ({ expectedVersion: 1, outcome: "FAILED", note: "The transfer bounced" }), ...FIN,
  },
  mismatch: {
    template: "/staff/refunds/{refundId}/mismatch", method: "POST", handler: mismatchRoute.POST, params: one("refundId"),
    body: () => ({ expectedVersion: 1, resolution: "ACCEPT_PROVIDER_AMOUNT", reference: "statement-A", reason }), ...FIN,
  },
  destinationVerify: {
    template: "/staff/vendors/{sellerId}/payout-destination/verify", method: "POST", handler: destinationVerifyRoute.POST, params: one("sellerId"),
    body: () => ({ expectedVersion: 1, expectedDestinationVersion: 1, reason }), ...FIN,
  },
  visibility: {
    template: "/staff/vendors/{sellerId}/visibility", method: "POST", handler: visibilityRoute.POST, params: one("sellerId"),
    body: () => ({ expectedVersion: 1, visible: true, reason }), persona: "staff", allowed: ["ADMIN"], denied: ["OPERATIONS", "FINANCE", "SUPPORT"],
  },
  stopOverride: {
    template: "/staff/orders/{orderId}/stops/override", method: "POST", handler: stopOverrideRoute.POST, params: one("orderId"),
    body: (ids) => ({ vendorOrderId: ids.vendorOrderId, expectedOrderVersion: 1, reason }), ...OPS,
  },
  dispatchBrief: { template: "/staff/orders/{orderId}/dispatch-brief", method: "GET", handler: dispatchBriefRoute.GET, params: one("orderId"), ...OPS },
  split: {
    template: "/staff/orders/{orderId}/split", method: "POST", handler: splitRoute.POST, params: one("orderId"),
    body: (ids) => ({ expectedOrderVersion: 1, vendorOrderIds: [ids.vendorOrderId], reason }), ...OPS,
  },
  heldAtHub: {
    template: "/staff/orders/{orderId}/held-at-hub", method: "POST", handler: heldAtHubRoute.POST, params: one("orderId"),
    body: (ids) => ({ fulfillmentId: ids.fulfillmentId, held: true, reason }), ...OPS,
  },
  complaintHold: {
    template: "/staff/orders/{orderId}/complaint-hold", method: "POST", handler: complaintHoldRoute.POST, params: one("orderId"),
    body: () => ({ paused: true, reason }), persona: "staff", allowed: ["ADMIN", "OPERATIONS", "FINANCE"], denied: ["SUPPORT"],
  },
  cancelSuspended: {
    template: "/staff/orders/{orderId}/cancel-suspended-slice", method: "POST", handler: cancelSuspendedRoute.POST, params: one("orderId"),
    body: (ids) => ({ vendorOrderId: ids.vendorOrderId, expectedVersion: 1, reason }), ...OPS,
  },
  commands: {
    template: "/staff/orders/{orderId}/commands", method: "POST", handler: commandsRoute.POST, params: one("orderId"),
    body: () => ({ action: "START_PREPARATION", expectedVersion: 1, reason }), ...OPS,
  },
} satisfies Record<string, RouteCase>;

/** The routes this task added (the order commands route is older; it only gained fulfillmentId). */
const NEW_ROUTES: RouteCase[] = Object.values(R).filter((route) => route !== R.commands);
const label = (route: RouteCase) => `${route.method} ${route.template}`;

// ---- Contract conformance -------------------------------------------------------------------

const contract = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "docs", "api", "API-Contract-v1.2.openapi.json"), "utf8")) as {
  info: { version: string; description: string };
  paths: Record<string, Record<string, { responses: Record<string, { content?: Record<string, { schema: object }> }> }>>;
  components: { schemas: Record<string, { properties?: Record<string, { enum?: string[] }>; oneOf?: { properties: Record<string, { enum?: string[] }> }[] }> };
};
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
const validators = new Map<string, ValidateFunction>();

function contractProblems(route: RouteCase, status: number, body: unknown): string[] {
  const operation = contract.paths[route.template]?.[route.method.toLowerCase()];
  if (!operation) return [`${label(route)} is not in the contract`];
  const response = operation.responses[String(status)] ?? (status >= 400 ? operation.responses.default : undefined);
  const schema = response?.content?.["application/json"]?.schema;
  if (!schema) return [`${label(route)}: status ${status} is not in the contract`];
  const id = `${label(route)} ${status >= 400 && !operation.responses[String(status)] ? "default" : status}`;
  let validator = validators.get(id);
  if (!validator) validators.set(id, (validator = ajv.compile({ ...schema, components: contract.components })));
  if (validator(body)) return [];
  return (validator.errors ?? []).map((e) => `${label(route)} ${status}: ${e.instancePath || "/"} ${e.message} ${JSON.stringify(e.params)}`);
}

// ---- Calls ----------------------------------------------------------------------------------

const RANDOM_IDS = (): Ids => ({
  orderId: randomUUID(), vendorOrderId: randomUUID(), payoutId: randomUUID(), refundId: randomUUID(), sellerId: randomUUID(), fulfillmentId: randomUUID(),
});

type HitOptions = CallOptions & { query?: string; ids?: Partial<Ids>; guest?: string };

/**
 * Calls a route as a browser would. Every answer, whatever its status, must be private and
 * uncacheable and must match the contract.
 */
async function hit(route: RouteCase, opts: HitOptions = {}) {
  const ids = { ...RANDOM_IDS(), ...opts.ids };
  const params = opts.params ?? route.params(ids);
  const pathname = route.template.replace(/\{(\w+)\}/g, (_, name: string) => encodeURIComponent(String(params[name]))) + (opts.query ?? "");
  const headers = { ...opts.headers, ...(opts.guest ? { cookie: `${GUEST_COOKIE}=${opts.guest}` } : {}) };
  const body = route.method === "GET" ? undefined : (opts.body ?? route.body?.(ids));
  const response = await call(route.handler, route.method, pathname, { ...opts, params, body, headers });
  const cache = response.headers.get("cache-control") ?? "";
  expect(cache, `${label(route)} ${response.status} cache-control`).toContain("no-store");
  expect(cache, `${label(route)} ${response.status} cache-control`).toContain("private");
  expect(contractProblems(route, response.status, response.body)).toEqual([]);
  return response;
}

const refusal = (response: { status: number; body: Json | null }) => ({ status: response.status, code: response.body?.code, message: response.body?.message });

// ---- Fixtures -------------------------------------------------------------------------------

type Staff = Awaited<ReturnType<typeof staffIdentity>>;
let staff: Record<StaffRole, Staff>;
let finance2: Staff;
const as = (role: StaffRole) => `${staff[role].authUserId}:aal2`;
const session = (member: Staff) => `${member.authUserId}:aal2`;

beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  staff = {
    ADMIN: await staffIdentity("ADMIN"),
    OPERATIONS: await staffIdentity("OPERATIONS"),
    FINANCE: await staffIdentity("FINANCE"),
    SUPPORT: await staffIdentity("SUPPORT"),
  };
  finance2 = await staffIdentity("FINANCE");
});

afterEach(() => {
  setAdaptersForTests({});
});

// Amounts chosen so that no number of a shop's own slice equals a number of the shopper's order.
const SHOP_A: ThirdPartySellerSeed = { subtotalRwf: 4_200n, lines: [{ quantity: 2, unitPriceRwf: 2_100n }], legDeliveryRwf: 1_500n };
const SHOP_B: ThirdPartySellerSeed = { subtotalRwf: 6_300n, lines: [{ quantity: 1, unitPriceRwf: 6_300n }], legDeliveryRwf: 2_000n };

const INSTRUCTIONS = "Ring the bell twice";

type ShopSide = { sellerId: string; vendorOrderId: string; session: string };

async function sessionOf(sellerId: string) {
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
  return `${member.authUserId}:aal2`;
}

/** The first rider trip and one pickup per live slice, as payment success plans them. */
async function planStops(orderId: string) {
  return transaction(async (tx) => {
    await setCommandTimeouts(tx);
    await lockOrderAggregate(tx, orderId);
    const fulfillment = await ensurePrimaryFulfillment(tx, orderId);
    await ensureStopsForOrder(tx, orderId, fulfillment.id);
    return fulfillment;
  });
}

/** A paid two-shop order with committed stock and planned pickups: both shops must accept. */
async function twoShopOrder(sellers: ThirdPartySellerSeed[] = [SHOP_A, SHOP_B]) {
  const seeded = await seedThirdPartyOrder({ sellers, state: "PAID", allocations: "COMMITTED" });
  await db().order.update({ where: { id: seeded.orderId }, data: { instructions: INSTRUCTIONS } });
  const fulfillment = await planStops(seeded.orderId);
  const sides: ShopSide[] = [];
  for (const [i, sellerId] of seeded.sellerIds.entries()) sides.push({ sellerId, vendorOrderId: seeded.vendorOrderIds[i]!, session: await sessionOf(sellerId) });
  return { orderId: seeded.orderId, fulfillmentId: fulfillment.id, a: sides[0]!, b: sides[1]!, sides };
}

const orderOf = (orderId: string) => db().order.findUniqueOrThrow({ where: { id: orderId } });
const versionOf = async (orderId: string) => (await orderOf(orderId)).version;
const sliceOf = (id: string) => db().vendorOrder.findUniqueOrThrow({ where: { id } });
const liveStop = (vendorOrderId: string) => db().fulfillmentStop.findFirstOrThrow({ where: { vendorOrderId, state: { not: "CANCELLED" } } });
const codeOf = async (vendorOrderId: string) => decryptPickupCode((await liveStop(vendorOrderId)).pickupCodeEncrypted!);
const wrongCodeFor = (code: string) => (code === "0000" ? "0001" : "0000");

/** The shop's own step over HTTP, with the order's current version. */
async function step(route: RouteCase, orderId: string, shop: ShopSide, extra: Json = {}) {
  const response = await hit(route, { vendor: shop.session, ids: { vendorOrderId: shop.vendorOrderId }, body: { expectedOrderVersion: await versionOf(orderId), ...extra } });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
  return response.body;
}

/** Everything a shop's request could have changed, for a before-and-after comparison. */
async function snapshot() {
  return {
    orders: await db().order.findMany({ orderBy: { id: "asc" } }),
    slices: await db().vendorOrder.findMany({ orderBy: { id: "asc" } }),
    stops: await db().fulfillmentStop.findMany({ orderBy: { id: "asc" } }),
    allocations: await db().allocation.findMany({ orderBy: { id: "asc" } }),
    idempotencyRecords: await db().idempotencyRecord.count(),
    obligations: await db().refundObligation.count(),
  };
}

function leaves(value: unknown, into: { keys: Set<string>; values: unknown[] } = { keys: new Set(), values: [] }) {
  if (Array.isArray(value)) for (const item of value) leaves(item, into);
  else if (value && typeof value === "object") {
    for (const [name, child] of Object.entries(value)) {
      into.keys.add(name);
      leaves(child, into);
    }
  } else into.values.push(value);
  return into;
}

const FORBIDDEN_KEYS = [
  "orderId", "totalRwf", "productsRwf", "deliveryRwf", "effectiveDeliveryRwf", "primaryDeliveryRwf", "extraStopDeliveryRwf", "legDeliveryRwf", "deliveryDropRwf",
  "obligationRwf", "recipient", "recipientName", "recipientPhone", "recipientEmail", "destinationLat", "destinationLng", "lat", "lng", "landmark", "instructions",
  "guestSessionId", "pickupCode", "pickupCodeHash", "pickupCodeEncrypted", "code", "sellerId", "orderCancelled", "needsShopperChoice", "shopperChoiceState",
];

/** Nothing of the shopper's order, the recipient, the other shops or any pickup code is in a shop's answer. */
async function expectNoLeak(body: unknown, orderId: string, own: ShopSide, others: ShopSide[]) {
  const order = await orderOf(orderId);
  const text = JSON.stringify(body);
  const { keys, values } = leaves(body);
  for (const name of FORBIDDEN_KEYS) expect(keys.has(name), `key ${name}`).toBe(false);

  const secrets: string[] = [
    order.id, order.guestSessionId, order.recipientName, order.recipientPhone, order.recipientPhone.replace(/^\+250/, ""), order.recipientEmail!, order.landmark!, order.instructions!,
  ];
  for (const other of others) {
    const slice = await sliceOf(other.vendorOrderId);
    secrets.push(other.vendorOrderId, other.sellerId, slice.reference);
  }
  for (const stop of await db().fulfillmentStop.findMany({ where: { orderId } })) {
    if (stop.pickupCodeHash) secrets.push(stop.pickupCodeHash);
    if (!stop.pickupCodeEncrypted) continue;
    secrets.push(stop.pickupCodeEncrypted);
    const code = decryptPickupCode(stop.pickupCodeEncrypted);
    // A four-digit code can sit inside an id or a time by chance, so it is compared with whole values.
    expect(values.includes(code), "pickup code").toBe(false);
    expect(text.includes(formatSpacedPickupCode(code)), "spaced pickup code").toBe(false);
  }
  for (const secret of secrets) {
    expect(secret.length, "a secret worth searching for").toBeGreaterThan(5);
    expect(text.includes(secret), `leaked ${secret}`).toBe(false);
  }

  // The order's money and the delivery point are numbers: compared with whole values. The fixture's
  // amounts make sure none of them is also a number of the shop's own slice.
  const ownSlice = await sliceOf(own.vendorOrderId);
  const ownNumbers = new Set([Number(ownSlice.subtotalRwf), Number(ownSlice.commissionRwf), Number(ownSlice.vendorNetRwf)]);
  const orderNumbers = [order.totalRwf, order.productsRwf, order.deliveryRwf, order.effectiveDeliveryRwf, order.primaryDeliveryRwf, order.extraStopDeliveryRwf]
    .filter((amount): amount is bigint => amount !== null && amount > 0n)
    .map(Number);
  expect(orderNumbers.length).toBeGreaterThanOrEqual(3);
  for (const amount of [...orderNumbers, Number(order.destinationLat), Number(order.destinationLng)]) {
    expect(ownNumbers.has(amount), `fixture: ${amount} is also one of the shop's own numbers`).toBe(false);
    expect(values.includes(amount), `leaked number ${amount}`).toBe(false);
  }
}

// ---- A shop's own orders --------------------------------------------------------------------

describe("vendor order routes: a shop sees and changes only its own slice", () => {
  it("lists and shows the shop's own slice and nothing of the shopper's order or the other shop", async () => {
    const { orderId, a, b } = await twoShopOrder();

    for (const [own, other] of [[a, b], [b, a]] as const) {
      const list = await hit(R.vendorList, { vendor: own.session });
      expect(list.status).toBe(200);
      expect(list.body.nextCursor).toBeNull();
      expect((list.body.items as Json[]).map((item) => item.vendorOrderId)).toEqual([own.vendorOrderId]);
      await expectNoLeak(list.body, orderId, own, [other]);

      const detail = await hit(R.vendorDetail, { vendor: own.session, ids: { vendorOrderId: own.vendorOrderId } });
      expect(detail.status).toBe(200);
      await expectNoLeak(detail.body, orderId, own, [other]);
    }

    const slice = await sliceOf(a.vendorOrderId);
    const detail = (await hit(R.vendorDetail, { vendor: a.session, ids: { vendorOrderId: a.vendorOrderId } })).body;
    expect(detail).toMatchObject({
      vendorOrderId: a.vendorOrderId,
      reference: slice.reference,
      state: "PAID_PENDING_ACCEPT",
      subtotalRwf: 4_200,
      commissionRwf: Number(slice.commissionRwf),
      vendorNetRwf: 4_200 - Number(slice.commissionRwf),
      commissionBps: slice.commissionBps,
      lineCount: 1,
      acceptedAt: null,
      readyForPickupAt: null,
      pickedUpAt: null,
      deliveredConfirmedAt: null,
      cancelledAt: null,
      cancellationReason: null,
      orderVersion: await versionOf(orderId),
      lines: [{ title: "Synthetic shop product", attributes: {}, quantity: 2, unitPriceRwf: 2_100, lineTotalRwf: 4_200 }],
      stop: { state: "PENDING_PACK", pickupCodeAttempts: 0, pickupCodeLocked: false },
    });
    // Exactly the documented stop fields: no code, hash or ciphertext can ride along.
    expect(Object.keys(detail.stop as Json).sort()).toEqual(["pickupCodeAttempts", "pickupCodeLocked", "sequence", "state"]);
  });

  it("answers another shop's slice exactly like a missing one on every route, and changes nothing", async () => {
    // Victims in the states where each command would work if it were not scoped to the caller's shop.
    const first = await twoShopOrder();
    const second = await twoShopOrder();
    const attacker = first.b;
    const pending = first.a; // PAID_PENDING_ACCEPT: accept and cancel would succeed
    const accepted = second.a; // ACCEPTED: ready would succeed
    const packed = second.b; // READY_FOR_PICKUP: the right pickup code would succeed
    await step(R.vendorAccept, second.orderId, accepted);
    await step(R.vendorAccept, second.orderId, packed);
    await step(R.vendorReady, second.orderId, packed);
    const packedCode = await codeOf(packed.vendorOrderId);

    const before = await snapshot();
    const attempts: { name: string; route: RouteCase; victim: ShopSide; body?: Json; query?: (id: string) => string }[] = [
      { name: "detail", route: R.vendorDetail, victim: pending },
      { name: "accept", route: R.vendorAccept, victim: pending, body: { expectedOrderVersion: await versionOf(first.orderId) } },
      { name: "cancel", route: R.vendorCancel, victim: pending, body: { expectedOrderVersion: await versionOf(first.orderId), reason: "Out of stock" } },
      { name: "ready", route: R.vendorReady, victim: accepted, body: { expectedOrderVersion: await versionOf(second.orderId) } },
      { name: "pickup-code", route: R.vendorPickup, victim: packed, body: { code: packedCode } },
    ];
    for (const attempt of attempts) {
      const missing = await hit(attempt.route, { vendor: attacker.session, body: attempt.body });
      expect(refusal(missing), `${attempt.name}: control`).toEqual({ status: 404, code: "NOT_FOUND", message: missing.body.message });
      const foreign = await hit(attempt.route, { vendor: attacker.session, ids: { vendorOrderId: attempt.victim.vendorOrderId }, body: attempt.body });
      expect(refusal(foreign), attempt.name).toEqual(refusal(missing));
      expect(Object.keys(foreign.body).sort(), attempt.name).toEqual(Object.keys(missing.body).sort());
    }

    // The list never includes another shop's slice, and another shop's id is no cursor either.
    const list = await hit(R.vendorList, { vendor: attacker.session });
    expect((list.body.items as Json[]).map((item) => item.vendorOrderId)).toEqual([attacker.vendorOrderId]);
    for (const state of ["PAID_PENDING_ACCEPT", "ACCEPTED", "READY_FOR_PICKUP"]) {
      const filtered = await hit(R.vendorList, { vendor: attacker.session, query: `?state=${state}` });
      expect((filtered.body.items as Json[]).every((item) => item.vendorOrderId === attacker.vendorOrderId), state).toBe(true);
    }
    const missingCursor = await hit(R.vendorList, { vendor: attacker.session, query: `?cursor=${randomUUID()}` });
    const foreignCursor = await hit(R.vendorList, { vendor: attacker.session, query: `?cursor=${pending.vendorOrderId}` });
    expect(refusal(missingCursor)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(refusal(foreignCursor)).toEqual(refusal(missingCursor));

    // Naming another shop as the account the screen was opened for is refused before anything is read.
    const otherAccount = await hit(R.vendorList, { vendor: attacker.session, query: `?expectedSellerId=${pending.sellerId}` });
    expect(refusal(otherAccount)).toMatchObject({ status: 409, code: "ACCOUNT_CHANGED" });

    expect(await snapshot()).toEqual(before);
    // The victims' own commands still work afterwards: nothing was locked, counted or consumed.
    expect((await step(R.vendorAccept, first.orderId, pending)).state).toBe("ACCEPTED");
    const collected = await hit(R.vendorPickup, { vendor: packed.session, ids: { vendorOrderId: packed.vendorOrderId }, body: { code: packedCode } });
    expect(collected.body).toMatchObject({ state: "PICKED_UP", stopState: "COLLECTED" });
  });

  it("walks a shop's order through accept, ready, the pickup code and cancel, with replays", async () => {
    const { orderId, a, b } = await twoShopOrder();
    const target = { vendor: a.session, ids: { vendorOrderId: a.vendorOrderId } };

    // A stale version is refused and changes nothing.
    const stale = await hit(R.vendorAccept, { ...target, body: { expectedOrderVersion: (await versionOf(orderId)) + 5 } });
    expect(refusal(stale)).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect((await sliceOf(a.vendorOrderId)).state).toBe("PAID_PENDING_ACCEPT");

    // Accept, and the same request again with the same key.
    const acceptKey = tokenKey();
    const acceptBody = { expectedOrderVersion: await versionOf(orderId) };
    const accepted = await hit(R.vendorAccept, { ...target, body: acceptBody, key: acceptKey });
    expect(accepted.status).toBe(200);
    expect(accepted.body).toEqual({ vendorOrderId: a.vendorOrderId, state: "ACCEPTED", stopState: "PENDING_PACK", orderVersion: await versionOf(orderId) });
    const acceptedAgain = await hit(R.vendorAccept, { ...target, body: acceptBody, key: acceptKey });
    expect(acceptedAgain.status).toBe(200);
    expect(acceptedAgain.body).toEqual(accepted.body);
    // The same key with another body is not a replay.
    const reused = await hit(R.vendorAccept, { ...target, body: { expectedOrderVersion: acceptBody.expectedOrderVersion + 1 }, key: acceptKey });
    expect(refusal(reused)).toMatchObject({ status: 409, code: "IDEMPOTENCY_CONFLICT" });
    await expectNoLeak(accepted.body, orderId, a, [b]);

    const ready = await step(R.vendorReady, orderId, a);
    expect(ready).toMatchObject({ state: "READY_FOR_PICKUP", stopState: "READY_FOR_PICKUP" });

    // A wrong code is a 422 on the code field and counts; a malformed one never reaches the module.
    const code = await codeOf(a.vendorOrderId);
    const wrong = await hit(R.vendorPickup, { ...target, body: { code: wrongCodeFor(code) } });
    expect(refusal(wrong)).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect((wrong.body.fieldErrors as Json[])[0]).toMatchObject({ field: "code" });
    expect(JSON.stringify(wrong.body)).not.toContain(formatSpacedPickupCode(code));
    for (const malformed of ["123", "12345", "12a4", " 1234"]) {
      expect(refusal(await hit(R.vendorPickup, { ...target, body: { code: malformed } })), malformed).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    }
    const afterWrong = (await hit(R.vendorDetail, target)).body;
    expect(afterWrong.stop).toMatchObject({ state: "READY_FOR_PICKUP", pickupCodeAttempts: 1, pickupCodeLocked: false });
    expect(MAX_PICKUP_CODE_ATTEMPTS).toBeGreaterThan(1);

    const pickupKey = tokenKey();
    const collected = await hit(R.vendorPickup, { ...target, body: { code }, key: pickupKey });
    expect(collected.status).toBe(200);
    expect(collected.body).toMatchObject({ state: "PICKED_UP", stopState: "COLLECTED" });
    expect((await hit(R.vendorPickup, { ...target, body: { code }, key: pickupKey })).body).toEqual(collected.body);
    await expectNoLeak(collected.body, orderId, a, [b]);
    // The code never reaches an idempotency record or the audit trail.
    const stored = JSON.stringify([
      await db().idempotencyRecord.findMany(),
      await db().auditEvent.findMany({ where: { entityId: { in: [orderId, a.vendorOrderId] } } }),
    ], (_, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
    expect(stored).not.toContain(`"${code}"`);
    expect(stored).not.toContain(formatSpacedPickupCode(code));

    // The other shop cancels its own slice. It is more than half of the order, so the shopper is
    // asked what to do, but the shop is told only where its own slice stands.
    const cancelKey = tokenKey();
    const cancelBody = { expectedOrderVersion: await versionOf(orderId), reason: "Out of stock" };
    const cancelled = await hit(R.vendorCancel, { vendor: b.session, ids: { vendorOrderId: b.vendorOrderId }, body: cancelBody, key: cancelKey });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toEqual({ vendorOrderId: b.vendorOrderId, state: "CANCELLED_BEFORE_PICKUP", stopState: "CANCELLED", orderVersion: await versionOf(orderId) });
    expect((await hit(R.vendorCancel, { vendor: b.session, ids: { vendorOrderId: b.vendorOrderId }, body: cancelBody, key: cancelKey })).body).toEqual(cancelled.body);
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");
    expect(await db().refundObligation.count({ where: { orderId, vendorOrderId: b.vendorOrderId } })).toBe(1);
    await expectNoLeak(cancelled.body, orderId, b, [a]);

    const cancelledDetail = (await hit(R.vendorDetail, { vendor: b.session, ids: { vendorOrderId: b.vendorOrderId } })).body;
    expect(cancelledDetail).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "Out of stock", stop: { state: "CANCELLED" } });
    expect(cancelledDetail.cancelledAt).not.toBeNull();
    await expectNoLeak(cancelledDetail, orderId, b, [a]);
    const byState = async (state: string) => ((await hit(R.vendorList, { vendor: b.session, query: `?state=${state}` })).body.items as Json[]).length;
    expect(await byState("CANCELLED_BEFORE_PICKUP")).toBe(1);
    expect(await byState("ACCEPTED")).toBe(0);
  });

  it("shows only paid, current slices, pages them, and refuses filters it does not know", async () => {
    const shop = await approvedVendor();
    // Three paid orders moved to one shop, so the list has something to page through.
    const mine: string[] = [];
    for (let i = 0; i < 3; i++) {
      const seeded = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "PAID" });
      advanceSeconds(60);
      await db().vendorOrder.update({ where: { id: seeded.vendorOrderIds[0]! }, data: { sellerId: shop.sellerId, createdAt: now() } });
      mine.unshift(seeded.vendorOrderIds[0]!);
    }
    // An unpaid basket and a slice of an earlier order revision are not the shop's orders.
    const unpaid = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "AWAITING_PAYMENT" });
    const superseded = await seedThirdPartyOrder({ sellers: [SHOP_A], state: "PAID" });
    await db().vendorOrder.update({ where: { id: unpaid.vendorOrderIds[0]! }, data: { sellerId: shop.sellerId } });
    await db().vendorOrder.update({ where: { id: superseded.vendorOrderIds[0]! }, data: { sellerId: shop.sellerId, supersededAt: now() } });

    const all = await hit(R.vendorList, { vendor: shop.session });
    expect((all.body.items as Json[]).map((item) => item.vendorOrderId)).toEqual(mine);
    const page1 = await hit(R.vendorList, { vendor: shop.session, query: "?limit=2" });
    expect((page1.body.items as Json[]).map((item) => item.vendorOrderId)).toEqual(mine.slice(0, 2));
    expect(page1.body.nextCursor).toBe(mine[1]);
    const page2 = await hit(R.vendorList, { vendor: shop.session, query: `?limit=2&cursor=${mine[1]}` });
    expect((page2.body.items as Json[]).map((item) => item.vendorOrderId)).toEqual(mine.slice(2));
    expect(page2.body.nextCursor).toBeNull();

    for (const hidden of [unpaid.vendorOrderIds[0]!, superseded.vendorOrderIds[0]!]) {
      const target = { vendor: shop.session, ids: { vendorOrderId: hidden } };
      expect(refusal(await hit(R.vendorDetail, target))).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(refusal(await hit(R.vendorAccept, target))).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(refusal(await hit(R.vendorCancel, target))).toMatchObject({ status: 404, code: "NOT_FOUND" });
      expect(refusal(await hit(R.vendorList, { vendor: shop.session, query: `?cursor=${hidden}` }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    }
    for (const query of ["?state=AWAITING_PAYMENT", "?state=NOPE", "?limit=0", "?limit=51", "?cursor=nope", "?sellerId=" + randomUUID(), "?orderId=" + randomUUID()]) {
      expect(refusal(await hit(R.vendorList, { vendor: shop.session, query })), query).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    }
  });
});

// ---- Who may call what ----------------------------------------------------------------------

describe("every new route: identity, role, strict bodies, ids and caching", () => {
  it("refuses callers who are signed out, signed in as the wrong kind of account, or lack the role", async () => {
    const shop = await approvedVendor();
    const guest = await newCustomer();
    const denials = () => db().auditEvent.count({ where: { action: "CAPABILITY_DENIED" } });

    for (const route of NEW_ROUTES) {
      const signedOut = await hit(route);
      expect(refusal(signedOut), `${label(route)} signed out`).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
      expect("payoutCode" in signedOut.body, label(route)).toBe(false);

      if (route.persona === "vendor") {
        // A staff session is no shop session, whatever the role.
        for (const role of ["ADMIN", "OPERATIONS", "FINANCE", "SUPPORT"] as const) {
          expect(refusal(await hit(route, { staff: as(role) })), `${label(route)} as ${role}`).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
        }
        // Nor is a shopper's guest session.
        expect(refusal(await hit(route, { guest: guest.token })), `${label(route)} as guest`).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
        continue;
      }

      // A shop session is no staff session: on its own it is signed out, and presented as a staff
      // identity it is an account without staff access.
      expect(refusal(await hit(route, { vendor: shop.session })), `${label(route)} as vendor`).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
      if (route.persona === "staff") {
        expect(refusal(await hit(route, { staff: shop.session })), `${label(route)} vendor as staff`).toMatchObject({ status: 403, code: "FORBIDDEN" });
        expect(refusal(await hit(route, { guest: guest.token })), `${label(route)} as guest`).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
      }
      for (const role of route.denied) {
        const audited = await denials();
        const denied = await hit(route, { staff: as(role) });
        expect(refusal(denied), `${label(route)} as ${role}`).toMatchObject({ status: 403, code: "FORBIDDEN" });
        expect("payoutCode" in denied.body, label(route)).toBe(false);
        expect(await denials(), `${label(route)} as ${role}: audited`).toBe(audited + 1);
      }
      // A role the route lets in gets past identity and role: the made-up ids are then simply not found
      // (or, for a list, an empty page).
      for (const role of route.allowed) {
        const admitted = await hit(route, { staff: as(role) });
        expect([200, 404], `${label(route)} as ${role}: ${JSON.stringify(admitted.body)}`).toContain(admitted.status);
      }
    }
  });

  it("refuses unknown body fields (422), malformed ids (404), other origins (403) and missing keys on every new route", async () => {
    const shop = await approvedVendor();
    const callerFor = (route: RouteCase): HitOptions => (route.persona === "vendor" ? { vendor: shop.session } : { staff: as(route.allowed[0]!) });
    const before = await snapshot();
    const audits = await db().auditEvent.count();

    for (const route of NEW_ROUTES) {
      const caller = callerFor(route);
      if (route.method === "POST") {
        const ids = RANDOM_IDS();
        // Fields no caller may set: each is refused by the schema before anything is read or written.
        for (const extra of [{ unexpected: true }, { orderId: randomUUID() }, { actorId: randomUUID() }, { state: "DELIVERED" }, { amountRwfOverride: 1 }]) {
          const body = { ...route.body!(ids), ...extra };
          if (Object.keys(body).length === Object.keys(route.body!(ids)).length) continue; // the route already takes this field
          const refused = await hit(route, { ...caller, ids, body });
          expect(refusal(refused), `${label(route)} + ${Object.keys(extra)[0]}`).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
          expect(refused.body.fieldErrors, label(route)).toContainEqual({ field: "body", message: "Unknown field." });
        }
        // A shop may never name the order or the shop it acts on.
        if (route.persona === "vendor") {
          const refused = await hit(route, { ...caller, ids, body: { ...route.body!(ids), sellerId: shop.sellerId } });
          expect(refusal(refused), `${label(route)} + sellerId`).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
        }
        expect(refusal(await hit(route, { ...caller, ids, body: {} })), `${label(route)} empty body`).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
        expect(refusal(await hit(route, { ...caller, ids, origin: false })), `${label(route)} cross-origin`).toMatchObject({ status: 403, code: "FORBIDDEN" });
        const noKey = await hit(route, { ...caller, ids, key: null });
        expect(noKey.status, `${label(route)} without Idempotency-Key`).toBeGreaterThanOrEqual(400);
        expect(noKey.status, `${label(route)} without Idempotency-Key`).toBeLessThan(500);
        expect(noKey.body.code, `${label(route)} without Idempotency-Key`).toBe("VALIDATION_ERROR");
      }
      const idName = /\{(\w+)\}/.exec(route.template)?.[1];
      if (idName) {
        for (const bad of ["not-a-uuid", "42", `${randomUUID()}0`, "' OR 1=1 --"]) {
          const refused = await hit(route, { ...caller, params: { [idName]: bad } });
          expect(refusal(refused), `${label(route)} id ${bad}`).toMatchObject({ status: 404, code: "NOT_FOUND" });
        }
      }
    }

    expect(await snapshot()).toEqual(before);
    expect(await db().vendorPayout.count()).toBe(0);
    expect(await db().auditEvent.count()).toBe(audits);
  });

  it("documents every new route, the trip id and the payout codes in the contract since v1.2.18", () => {
    // The contract has moved on (CC-55 is v1.2.19); these routes came with v1.2.18 and are still in it.
    expect(contract.info.description).toContain("v1.2.18: CC-54");
    for (const route of NEW_ROUTES) expect(contract.paths[route.template]?.[route.method.toLowerCase()], label(route)).toBeDefined();
    expect(contract.components.schemas.Error!.properties!.payoutCode!.enum).toEqual([
      "PAYOUT_OUTSTANDING", "PAYOUT_ON_HOLD", "PAYOUT_DESTINATION_MISSING", "PAYOUT_COOLDOWN", "PAYOUT_DESTINATION_UNVERIFIED", "PAYOUT_BELOW_MINIMUM",
      "PAYOUT_OVER_BALANCE", "PAYOUT_NOT_DRAFT", "PAYOUT_SAME_APPROVER", "PAYOUT_SOLO_ADMIN_ONLY", "PAYOUT_SOLO_NOTE_REQUIRED", "PAYOUT_TRANSITION_NOT_ALLOWED",
      "PAYOUT_REFERENCE_REQUIRED",
    ]);
    const withTrip = contract.components.schemas.OrderCommand!.oneOf!.filter((variant) => "fulfillmentId" in variant.properties).map((variant) => variant.properties.action!.enum![0]);
    expect(withTrip.sort()).toEqual(["ASSIGN_RIDER", "CONFIRM_DELIVERY", "HAND_OVER", "RECORD_FAILED_ATTEMPT"]);
  });
});

// ---- A shop out of good standing cannot cancel ----------------------------------------------

describe("POST /vendor/orders/{vendorOrderId}/cancel: the shop must be in good standing", () => {
  it("refuses a suspended or paused shop and a member in a two-step reset or switched off with 403, and changes nothing", async () => {
    const { orderId, b } = await twoShopOrder();
    const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId: b.sellerId } });
    const before = await snapshot();
    const seller = (data: Record<string, unknown>) => db().seller.update({ where: { id: b.sellerId }, data });
    const membership = (data: Record<string, unknown>) => db().sellerMembership.update({ where: { id: member.id }, data });
    const cases: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
      ["suspended shop", () => seller({ status: "SUSPENDED" }), () => seller({ status: "APPROVED" })],
      ["paused shop", () => seller({ isPaused: true }), () => seller({ isPaused: false })],
      ["two-step reset", () => membership({ mfaState: "RECOVERY_PENDING" }), () => membership({ mfaState: member.mfaState })],
      ["member switched off", () => membership({ isActive: false }), () => membership({ isActive: true })],
    ];
    for (const [name, apply, undo] of cases) {
      await apply();
      const refused = await hit(R.vendorCancel, { vendor: b.session, ids: { vendorOrderId: b.vendorOrderId }, body: { expectedOrderVersion: await versionOf(orderId), reason: "Out of stock" } });
      expect(refusal(refused), name).toMatchObject({ status: 403, code: "FORBIDDEN" });
      await undo();
      expect(await snapshot(), name).toEqual(before);
    }
    // Back in good standing, the cancel goes through.
    const cancelled = await hit(R.vendorCancel, { vendor: b.session, ids: { vendorOrderId: b.vendorOrderId }, body: { expectedOrderVersion: await versionOf(orderId), reason: "Out of stock" } });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP" });
  });

  it("shows a pickup as locked once the allowed wrong codes are used up, even before the lock time is written", async () => {
    const { a } = await twoShopOrder();
    const stop = await liveStop(a.vendorOrderId);
    await db().fulfillmentStop.update({ where: { id: stop.id }, data: { pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS, pickupCodeLockedAt: null } });
    const detail = (await hit(R.vendorDetail, { vendor: a.session, ids: { vendorOrderId: a.vendorOrderId } })).body;
    expect(detail.stop).toMatchObject({ pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS, pickupCodeLocked: true });
    await db().fulfillmentStop.update({ where: { id: stop.id }, data: { pickupCodeAttempts: MAX_PICKUP_CODE_ATTEMPTS - 1 } });
    expect((await hit(R.vendorDetail, { vendor: a.session, ids: { vendorOrderId: a.vendorOrderId } })).body.stop).toMatchObject({ pickupCodeLocked: false });
  });
});

// ---- The shopper's choice -------------------------------------------------------------------

describe("POST /orders/{orderId}/choice", () => {
  /** A two-shop order whose larger shop cancelled, so the shopper is asked; and the shopper's own session. */
  async function openChoice() {
    const { orderId, a, b } = await twoShopOrder();
    const order = await orderOf(orderId);
    const owner = `guest-${randomUUID()}-${randomUUID()}`;
    await db().guestSession.update({ where: { id: order.guestSessionId }, data: { tokenHash: hashToken(owner) } });
    await step(R.vendorCancel, orderId, b, { reason: "Out of stock" });
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");
    return { orderId, a, b, owner };
  }
  const answer = async (orderId: string, choice: "DELIVER_REMAINING" | "CANCEL_REST", extra: Json = {}) => ({ expectedVersion: await versionOf(orderId), choice, ...extra });

  it("lets the order's own shopper answer, once, and nobody else's session", async () => {
    const { orderId, owner } = await openChoice();
    const stranger = await newCustomer();
    const body = await answer(orderId, "DELIVER_REMAINING");

    expect(refusal(await hit(R.choice, { ids: { orderId }, body }))).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, guest: "x".repeat(40) }))).toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    // Another shopper is told what they would be told about an order that does not exist.
    const missing = await hit(R.choice, { body, guest: stranger.token });
    const foreign = await hit(R.choice, { ids: { orderId }, body, guest: stranger.token });
    expect(refusal(missing)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(refusal(foreign)).toEqual(refusal(missing));
    // Support staff may not answer for the shopper, even holding the shopper's own cookie.
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, staff: as("SUPPORT"), guest: owner }))).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, staff: as("FINANCE") }))).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");

    // An unknown field and an unknown choice are refused.
    expect(refusal(await hit(R.choice, { ids: { orderId }, body: { ...body, guestSessionId: stranger.id }, guest: owner }))).toMatchObject({ status: 422 });
    expect(refusal(await hit(R.choice, { ids: { orderId }, body: { ...body, choice: "AUTO_CANCELLED" }, guest: owner }))).toMatchObject({ status: 422 });
    expect(refusal(await hit(R.choice, { ids: { orderId }, body: { ...body, expectedVersion: body.expectedVersion + 3 }, guest: owner }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });

    const choiceKey = tokenKey();
    const answered = await hit(R.choice, { ids: { orderId }, body, guest: owner, key: choiceKey });
    expect(answered.status).toBe(200);
    expect(answered.body).toEqual({ state: "PAID", shopperChoiceState: "DELIVER_REMAINING", orderCancelled: false, cancelled: [] });
    expect((await hit(R.choice, { ids: { orderId }, body, guest: owner, key: choiceKey })).body).toEqual(answered.body);
    expect(await db().auditEvent.findFirst({ where: { entityId: orderId, action: SHOPPER_CHOICE_RESPONDED } })).toMatchObject({ actorType: "CUSTOMER" });

    // Answered: no second answer.
    const again = await hit(R.choice, { ids: { orderId }, body: await answer(orderId, "CANCEL_REST"), guest: owner });
    expect(refusal(again)).toMatchObject({ status: 409, code: "ACTION_NOT_ALLOWED" });
    expect((await orderOf(orderId)).state).toBe("PAID");
  });

  it("a tracking-link session answers without a guest cookie; a guest cut off by a reissue is told 404 (RF-22)", async () => {
    const { orderId, owner } = await openChoice();
    const body = await answer(orderId, "DELIVER_REMAINING");
    /** A private link exchanged in a browser with no guest session: its order-session cookie. */
    const linkCookie = async () => {
      const { token } = await transaction((tx) => issuePrivateLink(tx, orderId, { reason: "Support reissue" }));
      const exchanged = await exchangePrivateLink(token, { guestSession: null, orderSessionTokens: [], customer: null });
      if (exchanged.kind !== "OK" || !exchanged.session) throw new Error("the link was not exchanged");
      return { cookie: `${orderCookieName(orderId)}=${exchanged.session.token}` };
    };
    const missing = refusal(await hit(R.choice, { body, guest: owner }));
    expect(missing).toMatchObject({ status: 404, code: "NOT_FOUND" });

    // Support reissues the order's link: the browser that placed the order is cut off.
    const earlier = await linkCookie();
    await transaction((tx) => revokeOrderAccess(tx, orderId));
    const before = await snapshot();
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, guest: owner }))).toEqual(missing);
    // So is a session from a link issued before the reissue, and a cookie nobody issued.
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, headers: earlier }))).toEqual(missing);
    expect(refusal(await hit(R.choice, { ids: { orderId }, body, headers: { cookie: `${orderCookieName(orderId)}=${"y".repeat(43)}` } }))).toEqual(missing);
    // No cookie at all is still 401.
    expect(refusal(await hit(R.choice, { ids: { orderId }, body }))).toMatchObject({ status: 401, code: "UNAUTHORIZED" });
    expect(await snapshot()).toEqual(before);
    expect((await orderOf(orderId)).shopperChoiceState).toBe("PENDING");

    // The reissued link's session answers with no bb_guest cookie.
    const session = await linkCookie();
    const choiceKey = tokenKey();
    const answered = await hit(R.choice, { ids: { orderId }, body, headers: session, key: choiceKey });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body).toEqual({ state: "PAID", shopperChoiceState: "DELIVER_REMAINING", orderCancelled: false, cancelled: [] });
    expect((await hit(R.choice, { ids: { orderId }, body, headers: session, key: choiceKey })).body).toEqual(answered.body);
    expect(await db().auditEvent.findFirst({ where: { entityId: orderId, action: SHOPPER_CHOICE_RESPONDED } })).toMatchObject({ actorType: "CUSTOMER", actorId: null });
    // That session opens no other order.
    const other = await openChoice();
    expect(refusal(await hit(R.choice, { ids: { orderId: other.orderId }, body: await answer(other.orderId, "CANCEL_REST"), headers: session }))).toEqual(missing);
    expect((await orderOf(other.orderId)).shopperChoiceState).toBe("PENDING");
  });

  it("lets staff with orders.cancel answer for the shopper", async () => {
    const { orderId, a } = await openChoice();
    const choiceKey = tokenKey();
    const body = await answer(orderId, "CANCEL_REST", { reason: "The customer asked by phone" });
    const answered = await hit(R.choice, { ids: { orderId }, body, staff: as("OPERATIONS"), key: choiceKey });
    expect(answered.status).toBe(200);
    expect(answered.body).toMatchObject({ state: "CANCELLED", shopperChoiceState: "CANCEL_REST", orderCancelled: true });
    expect((answered.body.cancelled as Json[]).map((slice) => slice.vendorOrderId)).toEqual([a.vendorOrderId]);
    expect((await hit(R.choice, { ids: { orderId }, body, staff: as("OPERATIONS"), key: choiceKey })).body).toEqual(answered.body);
    expect(await orderOf(orderId)).toMatchObject({ state: "CANCELLED", shopperChoiceState: "CANCEL_REST" });
    expect(await db().auditEvent.findFirst({ where: { entityId: orderId, action: SHOPPER_CHOICE_RESPONDED } })).toMatchObject({ actorType: "STAFF", actorId: staff.OPERATIONS.staffId });

    // An administrator may too.
    const other = await openChoice();
    const byAdmin = await hit(R.choice, { ids: { orderId: other.orderId }, body: await answer(other.orderId, "DELIVER_REMAINING"), staff: as("ADMIN") });
    expect(byAdmin.body).toMatchObject({ shopperChoiceState: "DELIVER_REMAINING" });
  });
});

// ---- Finance: payouts -----------------------------------------------------------------------

const HOUR = 3_600_000;
const DESTINATION = "0788 123 457";

/** A shop with 18,000 RWF matured (20,000 delivered, 10% commission, hold over) and a verified destination. */
async function maturedSeller(patch: Record<string, unknown> = {}) {
  const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "DISPATCHED", paid: true });
  await transaction(async (tx) => {
    await lockOrderAggregate(tx, seeded.orderId);
    await postDeliveryEarnings(tx, seeded.orderId, now());
  });
  advanceSeconds(169 * 3_600);
  const at = now().getTime();
  const sellerId = seeded.sellerIds[0]!;
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField(DESTINATION), payoutDestinationMasked: "0788 ••• 457", payoutAccountHolderName: "Test Owner",
      payoutDestinationVersion: 1, payoutAccountUpdatedAt: new Date(at - 72 * HOUR), payoutDestinationVerifiedAt: new Date(at - 60 * HOUR), ...patch,
    },
  });
  return sellerId;
}

describe("staff payouts", () => {
  it("reserves, approves under dual control and resolves a payout, with replays and payout codes", async () => {
    const sellerId = await maturedSeller();
    const seller = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    const finance = as("FINANCE");

    expect((await hit(R.payoutList, { staff: finance })).body).toEqual({ items: [], nextCursor: null });

    const reserveKey = tokenKey();
    const reserved = await hit(R.payoutReserve, { staff: finance, body: { sellerId }, key: reserveKey });
    expect(reserved.status).toBe(201);
    expect(reserved.body).toMatchObject({
      sellerId, state: "DRAFT", adapter: "MANUAL_FINANCE", amountRwf: 18_000, destinationMasked: "0788 ••• 457", destinationVersion: 1,
      createdByStaffId: staff.FINANCE.staffId, approvedByStaffId: null, approvedAt: null, resolvedAt: null, version: 1,
    });
    const payoutId = reserved.body.id as string;
    const replayed = await hit(R.payoutReserve, { staff: finance, body: { sellerId }, key: reserveKey });
    expect(replayed.status).toBe(201);
    expect(replayed.body).toEqual(reserved.body);
    expect(await db().vendorPayout.count()).toBe(1);

    // A second reservation is refused by a payout rule: the body says which.
    const outstanding = await hit(R.payoutReserve, { staff: finance, body: { sellerId } });
    expect(outstanding.status).toBe(409);
    expect(outstanding.body).toMatchObject({ code: "ACTION_NOT_ALLOWED", payoutCode: "PAYOUT_OUTSTANDING" });
    expect(typeof outstanding.body.message).toBe("string");
    // An error that is not a payout refusal carries no payoutCode.
    const unknownShop = await hit(R.payoutReserve, { staff: finance, body: { sellerId: randomUUID() } });
    expect(refusal(unknownShop)).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect("payoutCode" in unknownShop.body).toBe(false);

    // The queue shows it, with the shop's name and never the destination.
    const list = await hit(R.payoutList, { staff: as("ADMIN"), query: `?state=DRAFT&sellerId=${sellerId}` });
    expect(list.body.items).toEqual([{ ...reserved.body, sellerName: seller.name }]);
    expect((await hit(R.payoutList, { staff: finance, query: "?state=PAID" })).body.items).toEqual([]);
    expect(refusal(await hit(R.payoutList, { staff: finance, query: "?state=NOPE" }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect(refusal(await hit(R.payoutList, { staff: finance, query: `?cursor=${randomUUID()}` }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    for (const text of [JSON.stringify(list.body), JSON.stringify(reserved.body)]) {
      expect(text).not.toContain(DESTINATION);
      expect(text).not.toContain(DESTINATION.replaceAll(" ", ""));
      expect(text).not.toContain(seller.payoutDestinationEncrypted!);
      expect(text).not.toContain("destinationSnapshotEncrypted");
    }

    // Dual control: the person who reserved it may not approve it.
    const self = await hit(R.payoutApprove, { staff: finance, ids: { payoutId }, body: { expectedVersion: 1 } });
    expect(self.status).toBe(409);
    expect(self.body).toMatchObject({ code: "ACTION_NOT_ALLOWED", payoutCode: "PAYOUT_SAME_APPROVER" });
    const staleApprove = await hit(R.payoutApprove, { staff: session(finance2), ids: { payoutId }, body: { expectedVersion: 7 } });
    expect(refusal(staleApprove)).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect("payoutCode" in staleApprove.body).toBe(false);

    const approveKey = tokenKey();
    const approved = await hit(R.payoutApprove, { staff: session(finance2), ids: { payoutId }, body: { expectedVersion: 1 }, key: approveKey });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ id: payoutId, state: "PROCESSING", approvedByStaffId: finance2.staffId, version: 2 });
    expect((await hit(R.payoutApprove, { staff: session(finance2), ids: { payoutId }, body: { expectedVersion: 1 }, key: approveKey })).body).toEqual(approved.body);
    const notDraft = await hit(R.payoutApprove, { staff: session(finance2), ids: { payoutId }, body: { expectedVersion: 2 } });
    expect(notDraft.body).toMatchObject({ code: "ACTION_NOT_ALLOWED", payoutCode: "PAYOUT_NOT_DRAFT" });

    // PAID needs the transfer reference: a validation refusal (422) that still names its rule.
    const noReference = await hit(R.payoutResolve, { staff: finance, ids: { payoutId }, body: { expectedVersion: 2, outcome: "PAID", note: "Sent by MoMo" } });
    expect(noReference.status).toBe(422);
    expect(noReference.body).toMatchObject({ code: "VALIDATION_ERROR", payoutCode: "PAYOUT_REFERENCE_REQUIRED" });
    const badMove = await hit(R.payoutResolve, { staff: finance, ids: { payoutId }, body: { expectedVersion: 2, outcome: "CANCELLED", note: "Changed our mind" } });
    expect(badMove.status).toBe(409);
    expect(badMove.body).toMatchObject({ code: "ACTION_NOT_ALLOWED", payoutCode: "PAYOUT_TRANSITION_NOT_ALLOWED" });
    // A note that holds a phone number is refused before it can be stored.
    const phoneNote = await hit(R.payoutResolve, { staff: finance, ids: { payoutId }, body: { expectedVersion: 2, outcome: "FAILED", note: `Sent to ${DESTINATION}` } });
    expect(refusal(phoneNote)).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });

    const resolveKey = tokenKey();
    const paidBody = { expectedVersion: 2, outcome: "PAID", providerReference: "MOMO-778899", note: "Sent by MoMo" };
    const paid = await hit(R.payoutResolve, { staff: finance, ids: { payoutId }, body: paidBody, key: resolveKey });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ id: payoutId, state: "PAID", providerReference: "MOMO-778899", version: 3 });
    expect(paid.body.resolvedAt).not.toBeNull();
    expect((await hit(R.payoutResolve, { staff: finance, ids: { payoutId }, body: paidBody, key: resolveKey })).body).toEqual(paid.body);
    expect(await db().vendorLedgerEntry.count({ where: { vendorPayoutId: payoutId, type: "PAYOUT_DEBIT" } })).toBe(1);
    expect(await db().vendorLedgerEntry.count({ where: { vendorPayoutId: payoutId, type: "PAYOUT_REVERSAL" } })).toBe(0);

    // Operations and Support can neither see nor move payouts; nothing they sent was written.
    for (const role of ["OPERATIONS", "SUPPORT"] as const) {
      for (const route of [R.payoutList, R.payoutReserve, R.payoutApprove, R.payoutResolve]) {
        expect(refusal(await hit(route, { staff: as(role), ids: { payoutId, sellerId } })), `${label(route)} as ${role}`).toMatchObject({ status: 403, code: "FORBIDDEN" });
      }
    }
    expect(await db().vendorPayout.findUniqueOrThrow({ where: { id: payoutId } })).toMatchObject({ state: "PAID", version: 3 });
  });

  it("names the rule for each reservation refusal and for a solo approval", async () => {
    const sellerId = await maturedSeller({ payoutDestinationVerifiedAt: null });
    const finance = as("FINANCE");
    const reserve = async (body: Json = { sellerId }) => (await hit(R.payoutReserve, { staff: finance, body })).body;
    const patch = (data: Record<string, unknown>) => db().seller.update({ where: { id: sellerId }, data });

    expect(await reserve()).toMatchObject({ code: "ACTION_NOT_ALLOWED", payoutCode: "PAYOUT_DESTINATION_UNVERIFIED" });
    await patch({ payoutAccountUpdatedAt: now() });
    expect(await reserve()).toMatchObject({ payoutCode: "PAYOUT_COOLDOWN" });
    await patch({ payoutDestinationEncrypted: null });
    expect(await reserve()).toMatchObject({ payoutCode: "PAYOUT_DESTINATION_MISSING" });
    await patch({ payoutHoldActive: true });
    expect(await reserve()).toMatchObject({ payoutCode: "PAYOUT_ON_HOLD" });
    await patch({
      payoutHoldActive: false, payoutDestinationEncrypted: encryptField(DESTINATION),
      payoutAccountUpdatedAt: new Date(now().getTime() - 72 * HOUR), payoutDestinationVerifiedAt: new Date(now().getTime() - 60 * HOUR),
    });
    expect(await reserve({ sellerId, amountRwf: 18_001 })).toMatchObject({ payoutCode: "PAYOUT_OVER_BALANCE" });
    expect(await reserve({ sellerId, amountRwf: 1 })).toMatchObject({ payoutCode: "PAYOUT_BELOW_MINIMUM" });
    expect(await db().vendorPayout.count()).toBe(0);

    // With one person left who can handle payouts, only an administrator may approve their own, with a note.
    await db().staffMember.updateMany({ where: { id: { in: [staff.FINANCE.staffId, finance2.staffId] } }, data: { isActive: false } });
    const admin = as("ADMIN");
    const draft = await hit(R.payoutReserve, { staff: admin, body: { sellerId, amountRwf: 10_000 } });
    expect(draft.status).toBe(201);
    const payoutId = draft.body.id as string;
    const noNote = await hit(R.payoutApprove, { staff: admin, ids: { payoutId }, body: { expectedVersion: 1 } });
    expect(noNote.status).toBe(422);
    expect(noNote.body).toMatchObject({ code: "VALIDATION_ERROR", payoutCode: "PAYOUT_SOLO_NOTE_REQUIRED" });
    const solo = await hit(R.payoutApprove, { staff: admin, ids: { payoutId }, body: { expectedVersion: 1, soloApprovalNote: "Nobody else is on duty" } });
    expect(solo.body).toMatchObject({ state: "PROCESSING", soloApprovalNote: "Nobody else is on duty", approvedByStaffId: staff.ADMIN.staffId });
  });
});

// ---- Finance: refund mismatch, destination check, visibility ----------------------------------

describe("staff refund mismatch, payout destination check and shop visibility", () => {
  /** A refund approved for 22,000 RWF that the provider paid as 21,000: SUCCEEDED and flagged MISMATCH. */
  async function mismatchedRefund() {
    class MismatchProvider extends FakePaymentAdapter {
      // The seeded receipt has no deposit in the simulator, so both provider calls are scripted.
      override async initiateRefund() {
        return { kind: "ACCEPTED", providerStatus: "ACCEPTED" } as const;
      }

      override async getRefund(refundId: string): Promise<RefundStatus> {
        return { kind: "SUCCEEDED", providerStatus: "COMPLETED", currency: "RWF", amountRwf: 21_000, evidence: { ref: refundId, observedAt: now().toISOString() } };
      }
    }
    setAdaptersForTests({ payments: new MismatchProvider() });
    const { orderId, receiptId } = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 20_000n, lines: [{ quantity: 1, unitPriceRwf: 20_000n }] }], state: "PAID" });
    await db().order.update({ where: { id: orderId }, data: { state: "CANCELLED" } });
    await db().refundCase.create({ data: { orderId, receiptId, source: "CANCELLATION", reason } });
    const requested = await requestRefund(staff.FINANCE, { orderId, receiptId: receiptId!, amountRwf: 22_000, reason }, key(), null);
    await decideRefund(staff.FINANCE, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason }, key(), null);
    await drainJobs();
    await settleAndDrain(10);
    const refund = await db().refund.findUniqueOrThrow({ where: { id: requested.id } });
    expect(refund).toMatchObject({ state: "SUCCEEDED", verificationFlag: "MISMATCH", providerAmountRwf: 21_000n });
    return refund;
  }

  it("lets Finance settle a refund amount mismatch, once", async () => {
    const refund = await mismatchedRefund();
    const ids = { refundId: refund.id };
    const body = { expectedVersion: refund.version, resolution: "ACCEPT_PROVIDER_AMOUNT", reference: "statement-A", reason };

    for (const role of ["OPERATIONS", "SUPPORT"] as const) {
      expect(refusal(await hit(R.mismatch, { staff: as(role), ids, body })), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    expect(refusal(await hit(R.mismatch, { staff: as("FINANCE"), ids, body: { ...body, expectedVersion: refund.version + 1 } }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect(refusal(await hit(R.mismatch, { staff: as("FINANCE"), ids, body: { ...body, resolution: "IGNORE" } }))).toMatchObject({ status: 422 });
    expect(refusal(await hit(R.mismatch, { staff: as("FINANCE"), ids, body: { ...body, reference: "0788 123 457" } }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect((await db().refund.findUniqueOrThrow({ where: { id: refund.id } })).verificationFlag).toBe("MISMATCH");

    const mismatchKey = tokenKey();
    const resolved = await hit(R.mismatch, { staff: as("FINANCE"), ids, body, key: mismatchKey });
    expect(resolved.status).toBe(200);
    expect(resolved.body).toMatchObject({ id: refund.id, amountRwf: 21_000, version: refund.version + 1, verificationFlag: null, state: "SUCCEEDED" });
    expect((await hit(R.mismatch, { staff: as("FINANCE"), ids, body, key: mismatchKey })).body).toEqual(resolved.body);
    expect(await db().auditEvent.count({ where: { action: "REFUND_MISMATCH_RESOLVED", entityId: refund.id } })).toBe(1);
    // Resolved: there is no mismatch left to resolve.
    const again = await hit(R.mismatch, { staff: as("ADMIN"), ids, body: { ...body, expectedVersion: refund.version + 1 } });
    expect(refusal(again)).toMatchObject({ status: 409, code: "ACTION_NOT_ALLOWED" });
  });

  it("lets Finance verify a shop's current payout destination, once per change", async () => {
    const sellerId = await maturedSeller({ payoutDestinationVerifiedAt: null });
    const seller = () => db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    const before = await seller();
    const ids = { sellerId };
    const body = { expectedVersion: before.version, expectedDestinationVersion: before.payoutDestinationVersion, reason: "Confirmed against the statement" };

    for (const role of ["OPERATIONS", "SUPPORT"] as const) {
      expect(refusal(await hit(R.destinationVerify, { staff: as(role), ids, body })), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    const finance = as("FINANCE");
    expect(refusal(await hit(R.destinationVerify, { staff: finance, ids, body: { ...body, expectedDestinationVersion: 0 } }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect(refusal(await hit(R.destinationVerify, { staff: finance, ids, body: { ...body, reason: `Called ${DESTINATION}` } }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect(refusal(await hit(R.destinationVerify, { staff: finance, ids, body: { ...body, destination: DESTINATION } }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect(refusal(await hit(R.destinationVerify, { staff: finance, body }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect((await seller()).payoutDestinationVerifiedAt).toBeNull();

    const verifyKey = tokenKey();
    const verified = await hit(R.destinationVerify, { staff: finance, ids, body, key: verifyKey });
    expect(verified.status).toBe(200);
    const after = await seller();
    expect(verified.body).toEqual({ destinationVersion: before.payoutDestinationVersion, verifiedAt: after.payoutDestinationVerifiedAt!.toISOString() });
    expect(after.version).toBe(before.version + 1);
    expect((await hit(R.destinationVerify, { staff: finance, ids, body, key: verifyKey })).body).toEqual(verified.body);
    expect(await db().auditEvent.count({ where: { entityId: sellerId, action: "PAYOUT_DESTINATION_VERIFIED" } })).toBe(1);
    expect(JSON.stringify(verified.body)).not.toContain(DESTINATION);
  });

  it("lets only an administrator show a shop to shoppers or hide it", async () => {
    const shop = await approvedVendor();
    const seller = () => db().seller.findUniqueOrThrow({ where: { id: shop.sellerId } });
    const before = await seller();
    expect(before.visibleToShoppers).toBe(false);
    const ids = { sellerId: shop.sellerId };
    const body = { expectedVersion: before.version, visible: true, reason: "Pilot shop is ready" };

    for (const role of ["OPERATIONS", "FINANCE", "SUPPORT"] as const) {
      expect(refusal(await hit(R.visibility, { staff: as(role), ids, body })), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    const admin = as("ADMIN");
    expect(refusal(await hit(R.visibility, { staff: admin, ids, body: { ...body, expectedVersion: before.version + 1 } }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect(refusal(await hit(R.visibility, { staff: admin, ids, body: { ...body, visible: "yes" } }))).toMatchObject({ status: 422 });
    expect(refusal(await hit(R.visibility, { staff: admin, body }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect((await seller()).visibleToShoppers).toBe(false);

    const visibilityKey = tokenKey();
    const shown = await hit(R.visibility, { staff: admin, ids, body, key: visibilityKey });
    expect(shown.status).toBe(200);
    expect(shown.body).toEqual({ sellerId: shop.sellerId, version: before.version + 1, visibleToShoppers: true });
    expect((await hit(R.visibility, { staff: admin, ids, body, key: visibilityKey })).body).toEqual(shown.body);
    expect(await db().auditEvent.count({ where: { entityId: shop.sellerId, action: "SELLER_VISIBILITY_CHANGED" } })).toBe(1);

    const hidden = await hit(R.visibility, { staff: admin, ids, body: { expectedVersion: before.version + 1, visible: false, reason: "Shop asked for a pause" } });
    expect(hidden.body).toEqual({ sellerId: shop.sellerId, version: before.version + 2, visibleToShoppers: false });
    // A shop that is not approved cannot be shown.
    await db().seller.update({ where: { id: shop.sellerId }, data: { status: "SUSPENDED" } });
    const suspended = await hit(R.visibility, { staff: admin, ids, body: { expectedVersion: before.version + 2, visible: true, reason: "Try again" } });
    expect(refusal(suspended)).toMatchObject({ status: 409, code: "ACTION_NOT_ALLOWED" });
  });
});

// ---- Operations -----------------------------------------------------------------------------

describe("staff operations on a marketplace order", () => {
  const ops = () => as("OPERATIONS");

  it("reads the dispatch brief, overrides a pickup, splits a trip, holds it and commands each trip by id", async () => {
    const { orderId, fulfillmentId, a, b } = await twoShopOrder();
    const ids = { orderId };

    // The brief: both pickups with their codes and, for a role that may read contact details, the recipient.
    const brief = await hit(R.dispatchBrief, { staff: ops(), ids });
    expect(brief.status).toBe(200);
    expect(brief.body.recipient).toMatchObject({ name: "Synthetic Recipient", phone: "+250788555111", landmark: "Blue gate", instructions: INSTRUCTIONS });
    const trips = brief.body.trips as { fulfillmentId: string; stops: { vendorOrderId: string; pickupCode: { spaced: string } | null }[] }[];
    expect(trips.map((trip) => trip.fulfillmentId)).toEqual([fulfillmentId]);
    expect(trips[0]!.stops.map((stop) => stop.vendorOrderId).sort()).toEqual([a.vendorOrderId, b.vendorOrderId].sort());
    for (const stop of trips[0]!.stops) expect(stop.pickupCode!.spaced).toBe(formatSpacedPickupCode(await codeOf(stop.vendorOrderId)));
    expect((await hit(R.dispatchBrief, { staff: as("ADMIN"), ids })).body.recipient).not.toBeNull();
    // Finance and Support hold no fulfillment.write: no brief, so no pickup codes.
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      const refused = await hit(R.dispatchBrief, { staff: as(role), ids });
      expect(refusal(refused), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
      expect(JSON.stringify(refused.body)).not.toContain("pickupCode");
    }
    // A shop gets nothing from it either.
    expect(refusal(await hit(R.dispatchBrief, { vendor: a.session, ids }))).toMatchObject({ status: 401, code: "UNAUTHORIZED" });

    // Both shops accept and pack over HTTP; Operations starts preparing.
    for (const shop of [a, b]) {
      await step(R.vendorAccept, orderId, shop);
      await step(R.vendorReady, orderId, shop);
    }
    const command = async (body: Json, staffSession = ops()) =>
      hit(R.commands, { staff: staffSession, ids, body: { expectedVersion: await versionOf(orderId), reason: "Dispatch", ...body } });
    expect((await command({ action: "START_PREPARATION" })).status).toBe(200);

    // Split shop B's pickup onto a second trip.
    const splitBody = async () => ({ expectedOrderVersion: await versionOf(orderId), vendorOrderIds: [b.vendorOrderId], reason: "Second rider" });
    for (const role of ["FINANCE", "SUPPORT"] as const) {
      expect(refusal(await hit(R.split, { staff: as(role), ids, body: await splitBody() })), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    expect(refusal(await hit(R.split, { staff: ops(), ids, body: { ...(await splitBody()), vendorOrderIds: [randomUUID()] } }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(refusal(await hit(R.split, { staff: ops(), ids, body: { ...(await splitBody()), vendorOrderIds: [b.vendorOrderId, b.vendorOrderId] } }))).toMatchObject({ status: 422 });
    const splitKey = tokenKey();
    const frozenSplit = await splitBody();
    const split = await hit(R.split, { staff: ops(), ids, body: frozenSplit, key: splitKey });
    expect(split.status).toBe(201);
    expect(split.body).toMatchObject({ orderId, sequence: 2 });
    const secondTrip = split.body.fulfillmentId as string;
    expect(secondTrip).not.toBe(fulfillmentId);
    const splitAgain = await hit(R.split, { staff: ops(), ids, body: frozenSplit, key: splitKey });
    expect(splitAgain.status).toBe(201);
    expect(splitAgain.body).toEqual(split.body);
    expect(await db().fulfillment.count({ where: { orderId } })).toBe(2);

    // Hold the second trip at the hub, and release it.
    const holdBody = { fulfillmentId: secondTrip, held: true, reason: "Missed the cutoff" };
    expect(refusal(await hit(R.heldAtHub, { staff: as("FINANCE"), ids, body: holdBody }))).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(refusal(await hit(R.heldAtHub, { staff: ops(), ids, body: { ...holdBody, fulfillmentId: randomUUID() } }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const holdKey = tokenKey();
    const held = await hit(R.heldAtHub, { staff: ops(), ids, body: holdBody, key: holdKey });
    expect(held.status).toBe(200);
    expect(held.body).toMatchObject({ orderId, fulfillmentId: secondTrip, heldAtHub: true });
    expect((await hit(R.heldAtHub, { staff: ops(), ids, body: holdBody, key: holdKey })).body).toEqual(held.body);
    const released = await hit(R.heldAtHub, { staff: as("ADMIN"), ids, body: { ...holdBody, held: false, reason: "Rider is here" } });
    expect(released.body).toMatchObject({ fulfillmentId: secondTrip, heldAtHub: false });

    // Operations confirms shop A's pickup without the shop's code.
    const overrideBody = async () => ({ vendorOrderId: a.vendorOrderId, expectedOrderVersion: await versionOf(orderId), reason: "Rider confirmed by phone" });
    expect(refusal(await hit(R.stopOverride, { staff: as("SUPPORT"), ids, body: await overrideBody() }))).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(refusal(await hit(R.stopOverride, { staff: ops(), ids, body: { ...(await overrideBody()), vendorOrderId: randomUUID() } }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    // A slice of another order is not this order's.
    const elsewhere = await twoShopOrder();
    expect(refusal(await hit(R.stopOverride, { staff: ops(), ids, body: { ...(await overrideBody()), vendorOrderId: elsewhere.a.vendorOrderId } }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    const overrideKey = tokenKey();
    const frozenOverride = await overrideBody();
    const overridden = await hit(R.stopOverride, { staff: ops(), ids, body: frozenOverride, key: overrideKey });
    expect(overridden.status).toBe(200);
    expect(overridden.body).toMatchObject({ orderId, vendorOrderId: a.vendorOrderId, state: "PICKED_UP", stopState: "COLLECTED" });
    expect((await hit(R.stopOverride, { staff: ops(), ids, body: frozenOverride, key: overrideKey })).body).toEqual(overridden.body);
    expect(await liveStop(a.vendorOrderId)).toMatchObject({ state: "COLLECTED", collectedByActorType: "STAFF", overrideReason: "Rider confirmed by phone" });

    // Trip commands name their trip: the second trip gets its own rider, the first stays unassigned.
    const tripRider = async (id: string) => (await db().fulfillment.findUniqueOrThrow({ where: { id } })).riderReference;
    expect(refusal(await command({ action: "ASSIGN_RIDER", riderReference: "RIDER-X", fulfillmentId: "not-a-uuid" }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect(refusal(await command({ action: "ASSIGN_RIDER", riderReference: "RIDER-X", fulfillmentId: randomUUID() }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(refusal(await command({ action: "ASSIGN_RIDER", riderReference: "RIDER-X", fulfillmentId: elsewhere.fulfillmentId }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    // A command that acts on no trip does not take a trip id.
    expect(refusal(await command({ action: "HOLD", fulfillmentId: secondTrip }))).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
    expect([await tripRider(fulfillmentId), await tripRider(secondTrip)]).toEqual([null, null]);
    expect((await command({ action: "ASSIGN_RIDER", riderReference: "RIDER-2", fulfillmentId: secondTrip })).status).toBe(200);
    expect([await tripRider(fulfillmentId), await tripRider(secondTrip)]).toEqual([null, "RIDER-2"]);
    // Without a trip id it is the first trip, as before.
    expect((await command({ action: "ASSIGN_RIDER", riderReference: "RIDER-1" })).status).toBe(200);
    expect([await tripRider(fulfillmentId), await tripRider(secondTrip)]).toEqual(["RIDER-1", "RIDER-2"]);
    // Shop A's goods are with the rider: trip 1 leaves on its own, trip 2 stays.
    const handedOver = await command({ action: "HAND_OVER", riderReference: "RIDER-1", occurredAt: now().toISOString(), fulfillmentId });
    expect(handedOver.status, JSON.stringify(handedOver.body)).toBe(200);
    const tripState = async (id: string) => (await db().fulfillment.findUniqueOrThrow({ where: { id } })).state;
    expect([await tripState(fulfillmentId), await tripState(secondTrip)]).toEqual(["COLLECTED", "ASSIGNED"]);
    expect((await hit(R.dispatchBrief, { staff: ops(), ids })).status).toBe(200);
  });

  it("pauses and releases the payouts of an order's shops for a complaint", async () => {
    const { orderId, a, b } = await twoShopOrder();
    const ids = { orderId };
    const held = async () => (await db().seller.findMany({ where: { id: { in: [a.sellerId, b.sellerId] } }, orderBy: { id: "asc" } })).map((seller) => seller.payoutHoldActive);

    const denied = await hit(R.complaintHold, { staff: as("SUPPORT"), ids, body: { paused: true, reason: "Damaged item reported" } });
    expect(refusal(denied)).toMatchObject({ status: 403, code: "FORBIDDEN" });
    expect(await db().auditEvent.count({ where: { action: "CAPABILITY_DENIED", actorId: staff.SUPPORT.staffId } })).toBe(1);
    expect(refusal(await hit(R.complaintHold, { staff: ops(), body: { paused: true, reason } }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(await held()).toEqual([false, false]);

    // Operations pauses (fulfillment.write).
    const pauseKey = tokenKey();
    const pauseBody = { paused: true, reason: "Damaged item reported" };
    const paused = await hit(R.complaintHold, { staff: ops(), ids, body: pauseBody, key: pauseKey });
    expect(paused.status).toBe(200);
    expect(paused.body).toMatchObject({ orderId, complaintPayoutHoldActive: true });
    expect((paused.body.sellers as Json[]).map((seller) => seller.payoutHoldActive)).toEqual([true, true]);
    expect((await hit(R.complaintHold, { staff: ops(), ids, body: pauseBody, key: pauseKey })).body).toEqual(paused.body);
    expect(await held()).toEqual([true, true]);

    // Finance releases (refunds.approve).
    const releasedByFinance = await hit(R.complaintHold, { staff: as("FINANCE"), ids, body: { paused: false, reason: "Complaint settled" } });
    expect(releasedByFinance.status).toBe(200);
    expect(releasedByFinance.body).toMatchObject({ complaintPayoutHoldActive: false });
    expect(await held()).toEqual([false, false]);
    expect((await hit(R.complaintHold, { staff: as("ADMIN"), ids, body: pauseBody })).body).toMatchObject({ complaintPayoutHoldActive: true });
  });

  it("cancels a suspended shop's slice so the rest of the order can go", async () => {
    const { orderId, a, b } = await twoShopOrder();
    const ids = { orderId };
    const body = async (vendorOrderId = a.vendorOrderId) => ({ vendorOrderId, expectedVersion: await versionOf(orderId), reason: "Shop suspended" });

    // Not suspended yet: refused.
    expect(refusal(await hit(R.cancelSuspended, { staff: ops(), ids, body: await body() }))).toMatchObject({ status: 409, code: "ACTION_NOT_ALLOWED" });
    await db().seller.update({ where: { id: a.sellerId }, data: { status: "SUSPENDED" } });
    await db().vendorOrder.update({ where: { id: a.vendorOrderId }, data: { state: "ON_HOLD" } });

    for (const role of ["FINANCE", "SUPPORT"] as const) {
      expect(refusal(await hit(R.cancelSuspended, { staff: as(role), ids, body: await body() })), role).toMatchObject({ status: 403, code: "FORBIDDEN" });
    }
    expect(refusal(await hit(R.cancelSuspended, { staff: ops(), ids, body: await body(b.vendorOrderId) }))).toMatchObject({ status: 409, code: "ACTION_NOT_ALLOWED" });
    expect(refusal(await hit(R.cancelSuspended, { staff: ops(), ids, body: await body(randomUUID()) }))).toMatchObject({ status: 404, code: "NOT_FOUND" });
    expect(refusal(await hit(R.cancelSuspended, { staff: ops(), ids, body: { ...(await body()), expectedVersion: (await versionOf(orderId)) + 1 } }))).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    expect((await sliceOf(a.vendorOrderId)).state).toBe("ON_HOLD");

    // The reason is shown to the suspended shop: a phone or account number in it is refused.
    for (const reason of ["Owner unreachable on 0788 123 457", "Pay account 4002 1178 9901 instead"]) {
      const refused = await hit(R.cancelSuspended, { staff: ops(), ids, body: { ...(await body()), reason } });
      expect(refusal(refused), reason).toMatchObject({ status: 422, code: "VALIDATION_ERROR" });
      expect(refused.body.fieldErrors, reason).toMatchObject([{ field: "reason" }]);
    }
    expect((await sliceOf(a.vendorOrderId)).state).toBe("ON_HOLD");

    const cancelKey = tokenKey();
    const frozen = await body();
    const cancelled = await hit(R.cancelSuspended, { staff: ops(), ids, body: frozen, key: cancelKey });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body).toMatchObject({
      vendorOrderId: a.vendorOrderId, state: "CANCELLED_BEFORE_PICKUP", orderCancelled: false, needsShopperChoice: false, orderState: "PAID",
      remainingVendorOrderIds: [b.vendorOrderId], obligationRwf: expect.any(Number), deliveryDropRwf: expect.any(Number),
    });
    expect((await hit(R.cancelSuspended, { staff: ops(), ids, body: frozen, key: cancelKey })).body).toEqual(cancelled.body);
    expect(await sliceOf(a.vendorOrderId)).toMatchObject({ state: "CANCELLED_BEFORE_PICKUP", cancellationReason: "Shop suspended" });
    expect((await sliceOf(b.vendorOrderId)).state).toBe("PAID_PENDING_ACCEPT");
    expect(await db().refundObligation.count({ where: { orderId, vendorOrderId: a.vendorOrderId } })).toBe(1);

    // The suspended shop itself can no longer act on its orders.
    expect(refusal(await hit(R.vendorList, { vendor: a.session }))).toMatchObject({ status: 403, code: "FORBIDDEN" });
  });
});
