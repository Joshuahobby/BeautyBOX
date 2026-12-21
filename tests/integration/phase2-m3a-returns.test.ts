import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import { encryptField } from "@/server/crypto";
import { vendorOrderReference } from "@/modules/orders/vendor-orders";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { maskPhone } from "@/modules/shared/phone";
import { applyOrderCommand, type OrderCommand } from "@/modules/fulfillment/commands";
import { acceptReturn, type AcceptReturnInput } from "@/modules/returns/returns";
import { canReturn, RETURN_WINDOW_HOURS } from "@/modules/returns/policy";
import { getOrderReturns } from "@/modules/returns/read";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { NextRequest } from "next/server";
import { GET as getReturns, POST as postReturn } from "@/app/api/v1/staff/orders/[orderId]/returns/route";
import { captureSql, params, seedThirdPartyOrder, staffIdentity, type ThirdPartySellerSeed } from "./vendor-helpers";
import { addToCart, advanceSeconds, drainJobs, key, newCustomer, ownerQuery, pay, readyCheckout, resetDatabase, seedShop, settleAndDrain, type Shop } from "./harness";

// Phase 2 M3a Task 8: unit-level returns. A return refunds exactly the returned units (bundle
// saving included), claws the seller net of those units back from a third-party shop, charges
// the collection fee to the right party, refunds the delivery fee once per order for a fault,
// and moves stock only for BeautyBOX's own goods put back on the shelf.

const HOUR = 3_600_000;

let shop: Shop;
let ops: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  ops = await staffIdentity("OPERATIONS");
});

// ---- fixtures ---------------------------------------------------------------------------------

async function command(orderId: string, cmd: Omit<OrderCommand, "expectedVersion"> & Record<string, unknown>) {
  const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
  await applyOrderCommand(ops, orderId, { ...cmd, expectedVersion: order.version } as OrderCommand, key(), null);
}

/** A BeautyBOX order paid, packed, handed over and confirmed delivered through the real commands. */
async function deliveredFirstPartyOrder(quantity = 1) {
  const customer = await newCustomer();
  await addToCart(customer, shop.cleanser.id, quantity);
  const { attemptId } = await pay(customer, await readyCheckout(customer));
  await drainJobs();
  await settleAndDrain();
  const { orderId } = await db().paymentAttempt.findUniqueOrThrow({ where: { id: attemptId } });
  await command(orderId, { action: "START_PREPARATION", reason: "Packed" });
  await command(orderId, { action: "ASSIGN_RIDER", reason: "Rider booked", riderReference: "RIDER-1" });
  await command(orderId, { action: "HAND_OVER", reason: "Collected", riderReference: "RIDER-1", occurredAt: new Date().toISOString() });
  await command(orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
  const lines = await db().orderLine.findMany({ where: { orderId }, orderBy: { id: "asc" } });
  return { orderId, lines };
}

/** A delivered synthetic third-party order (every slice earned at delivery). Lines are returned per seller, in seed order. */
async function deliveredThirdPartyOrder(sellers: ThirdPartySellerSeed[]) {
  const seeded = await seedThirdPartyOrder({ sellers, state: "DELIVERED", paid: true });
  const lines = await db().orderLine.findMany({ where: { orderId: seeded.orderId }, include: { variant: { include: { product: true } } } });
  const linesBySeller = seeded.sellerIds.map((sellerId) => lines.filter((l) => l.variant.product.sellerId === sellerId).sort((a, b) => Number(b.unitPriceRwf - a.unitPriceRwf)));
  return { ...seeded, linesBySeller };
}

/**
 * A delivered order with one BeautyBOX line (1 x 15,000 cleanser, shipped from a real lot) and one
 * third-party shop line (1 x 6,000 at 10%): seeded as a dispatched shop order, extended with the
 * first-party line, slice and shipped allocation and a receipt for the new total in one
 * transaction, then confirmed delivered through the real command (the shop's slice earns).
 */
async function deliveredMixedOrder() {
  const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 6_000n, lines: [{ quantity: 1, unitPriceRwf: 6_000n }] }], state: "DISPATCHED", paid: false });
  const lot = await db().inventoryLot.findFirstOrThrow({ where: { variantId: shop.cleanser.id }, orderBy: { id: "asc" } });
  const ids = await transaction(async (tx) => {
    const at = now();
    const order = await tx.order.findUniqueOrThrow({ where: { id: seeded.orderId } });
    const line = await tx.orderLine.create({ data: {
      orderId: order.id, snapshotRevision: 1, variantId: shop.cleanser.id, sku: "T-CLEANSER", title: "Test Cleanser", attributes: {},
      unitPriceRwf: 15_000n, quantity: 1, lineTotalRwf: 15_000n,
    } });
    const slice = await tx.vendorOrder.create({ data: {
      orderId: order.id, snapshotRevision: 1, sellerId: shop.seller.id, sellerType: "FIRST_PARTY", sliceIndex: 2,
      reference: vendorOrderReference(order.reference, 1, 2), state: "IN_TRANSIT", subtotalRwf: 15_000n, lineCount: 1, acceptedAt: at,
      commissionBps: 0, commissionRwf: 0n, vendorNetRwf: 15_000n, commissionRule: "LR1",
    } });
    await tx.allocation.create({ data: { orderLineId: line.id, lotId: lot.id, quantity: 1, state: "SHIPPED" } });
    const totalRwf = order.totalRwf + 15_000n;
    await tx.order.update({ where: { id: order.id }, data: { productsRwf: order.productsRwf + 15_000n, totalRwf, paymentState: "PAID", paidAt: at } });
    const phone = "+250788555111";
    const attempt = await tx.paymentAttempt.create({ data: {
      orderId: order.id, provider: "FAKE", providerDepositId: randomUUID(), orderSnapshotRevision: 1, amountRwf: totalRwf, method: "MTN_MOMO_RWA",
      payerPhoneEncrypted: encryptField(phone), payerPhoneMasked: maskPhone(phone), state: "SUCCEEDED", initiationAcceptedAt: at, resolvedAt: at,
    } });
    const receipt = await tx.paymentReceipt.create({ data: {
      attemptId: attempt.id, orderId: order.id, providerTransactionId: `synthetic-${randomUUID()}`, verifiedAmountRwf: totalRwf, currency: "RWF",
      disposition: "APPLIED", evidenceRef: "synthetic", verifiedAt: at,
    } });
    return { firstPartyLineId: line.id, firstPartySliceId: slice.id, receiptId: receipt.id, totalRwf };
  });
  await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
  const shopLine = await db().orderLine.findFirstOrThrow({ where: { orderId: seeded.orderId, id: { not: ids.firstPartyLineId } } });
  return { ...seeded, ...ids, lotId: lot.id, shopLineId: shopLine.id, shopSliceId: seeded.vendorOrderIds[0]!, shopSellerId: seeded.sellerIds[0]! };
}

/**
 * Synthetic orders are written straight to the database, so the simulated provider has never seen
 * their deposits. Register each SUCCEEDED attempt's deposit so the fake provider can refund it.
 */
async function registerSimulatedDeposits(orderId: string) {
  const attempts = await db().paymentAttempt.findMany({ where: { orderId, state: "SUCCEEDED" } });
  for (const a of attempts) {
    await ownerQuery(
      `INSERT INTO devsim.deposits (deposit_id, amount, currency, provider, msisdn_hash, scenario, created_at, settles_at, final_status)
       VALUES ($1, $2, 'RWF', $3, 'synthetic', 'SUCCESS', now(), now(), 'COMPLETED') ON CONFLICT (deposit_id) DO NOTHING`,
      [a.providerDepositId, String(a.amountRwf), a.method],
    );
  }
}

/** A goodwill refund requested on a STAFF_REQUEST case and approved by finance. */
async function approvedGoodwill(orderId: string, receiptId: string, amountRwf: number) {
  await registerSimulatedDeposits(orderId);
  const finance = await staffIdentity("FINANCE");
  const requested = await requestRefund(finance, { orderId, receiptId, amountRwf, reason: "Late delivery, goodwill" }, key(), null);
  return decideRefund(finance, requested.id, { expectedVersion: requested.version, decision: "APPROVE", reason: "ok" }, key(), null);
}

/** Runs the jobs until the fake provider has settled the refund. */
async function settleRefund(refundId: string) {
  for (let i = 0; i < 8; i += 1) {
    await drainJobs();
    const r = await db().refund.findUniqueOrThrow({ where: { id: refundId } });
    if (r.state === "SUCCEEDED" || r.state === "FAILED") return r;
    advanceSeconds(10);
  }
  return db().refund.findUniqueOrThrow({ where: { id: refundId } });
}

async function approveAndSettle(refundId: string) {
  const finance = await staffIdentity("FINANCE");
  const refund = await db().refund.findUniqueOrThrow({ where: { id: refundId } });
  await decideRefund(finance, refundId, { expectedVersion: refund.version, decision: "APPROVE", reason: "ok" }, key(), null);
  return settleRefund(refundId);
}

/** The default: 3 units of 1,000 with a bundle saving of 1, so the line total is 2,999 (10% commission 300, net 2,699). */
const bundleSeller = (): ThirdPartySellerSeed => ({ subtotalRwf: 2_999n, lines: [{ quantity: 3, unitPriceRwf: 1_000n, bundleSavingRwf: 1n }] });

function input(orderId: string, lines: { orderLineId: string; quantity: number }[], extra: Partial<AcceptReturnInput> = {}): AcceptReturnInput {
  return { orderId, lines, reason: "FAULTY", sealed: false, disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Pump broken on arrival", ...extra };
}

const record = (staff: StaffIdentity, value: AcceptReturnInput, idempotencyKey = key()) => acceptReturn(staff, value, idempotencyKey, null);

const ledger = (where: Record<string, unknown> = {}) => db().vendorLedgerEntry.findMany({ where: { type: { not: "EARNING" }, ...where }, orderBy: [{ createdAt: "asc" }, { dedupeKey: "asc" }] });

// ---- policy -------------------------------------------------------------------------------------

describe("return policy (canReturn)", () => {
  const delivered = new Date("2026-12-01T08:00:00Z");
  const at = (hours: number) => new Date(delivered.getTime() + hours * HOUR);

  it("allows 7 days from the server-confirmed delivery", () => {
    expect(RETURN_WINDOW_HOURS).toBe(168);
    expect(canReturn({ reason: "FAULTY", sealed: false, deliveredConfirmedAt: delivered, at: at(168) })).toEqual({ ok: true });
    expect(canReturn({ reason: "FAULTY", sealed: false, deliveredConfirmedAt: delivered, at: at(168.01) })).toEqual({ ok: false, code: "OUTSIDE_WINDOW" });
  });

  it("change of mind only for sealed items; an opened item only for a fault", () => {
    expect(canReturn({ reason: "CHANGE_OF_MIND", sealed: false, deliveredConfirmedAt: delivered, at: at(1) })).toEqual({ ok: false, code: "NOT_SEALED" });
    expect(canReturn({ reason: "CHANGE_OF_MIND", sealed: true, deliveredConfirmedAt: delivered, at: at(1) })).toEqual({ ok: true });
    for (const reason of ["FAULTY", "DAMAGED", "WRONG_ITEM", "EXPIRED"] as const) {
      expect(canReturn({ reason, sealed: false, deliveredConfirmedAt: delivered, at: at(1) })).toEqual({ ok: true });
    }
  });

  it("nothing is returnable before delivery is confirmed", () => {
    expect(canReturn({ reason: "FAULTY", sealed: true, deliveredConfirmedAt: null, at: at(1) })).toEqual({ ok: false, code: "NOT_DELIVERED" });
  });
});

// ---- money ---------------------------------------------------------------------------------------

describe("acceptReturn: refunds and seller clawbacks", () => {
  it("three returns of one unit refund the line exactly", async () => {
    const { orderId, linesBySeller, vendorOrderIds } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    expect(line.lineTotalRwf).toBe(2_999n);
    const change = { reason: "CHANGE_OF_MIND" as const, sealed: true, disposition: "RETURN_TO_SELLER" as const };
    const views = [];
    for (let i = 0; i < 3; i += 1) views.push(await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], change)));

    // Units are consumed from the highest number down: 3 (999, the short unit), then 2, then 1.
    expect(views.map((v) => v.lines[0]!)).toMatchObject([
      { firstUnit: 3, lastUnit: 3, netRwf: 999 },
      { firstUnit: 2, lastUnit: 2, netRwf: 1_000 },
      { firstUnit: 1, lastUnit: 1, netRwf: 1_000 },
    ]);
    expect(views.reduce((n, v) => n + v.refundRwf, 0)).toBe(2_999);
    const refunds = await db().refund.findMany();
    expect(refunds.reduce((n, r) => n + r.amountRwf, 0n)).toBe(2_999n);
    // The whole line is clawed back: exactly the slice's seller net.
    const slice = await db().vendorOrder.findUniqueOrThrow({ where: { id: vendorOrderIds[0]! } });
    const clawbacks = await ledger({ type: "RETURN_CLAWBACK" });
    expect(clawbacks.reduce((n, e) => n + e.amountRwf, 0n)).toBe(-slice.vendorNetRwf!);
    expect(slice.vendorNetRwf).toBe(2_699n);
    // A fourth unit does not exist.
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], change))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("clawback equals seller net of the returned units", async () => {
    // Lines 2 x 10,000 and 1 x 5,000: commission 2,500 shared 2,000 / 500 by line total.
    const { orderId, linesBySeller, vendorOrderIds, sellerIds } = await deliveredThirdPartyOrder([
      { subtotalRwf: 25_000n, lines: [{ quantity: 2, unitPriceRwf: 10_000n }, { quantity: 1, unitPriceRwf: 5_000n }] },
    ]);
    const [big] = linesBySeller[0]!;
    const before = now();
    const view = await record(ops, input(orderId, [{ orderLineId: big!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    expect(view.lines).toMatchObject([{ orderLineId: big!.id, vendorOrderId: vendorOrderIds[0], quantity: 1, firstUnit: 2, lastUnit: 2, netRwf: 10_000, commissionRwf: 1_000 }]);
    const [clawback] = await ledger({ type: "RETURN_CLAWBACK" });
    expect(clawback).toMatchObject({
      sellerId: sellerIds[0], vendorOrderId: vendorOrderIds[0], returnRecordId: view.id, amountRwf: -9_000n, dedupeKey: `clawback:${view.id}:${vendorOrderIds[0]}`,
    });
    // Ruling R4: return entries are available at once.
    expect(clawback!.availableAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(clawback!.availableAt.getTime()).toBeLessThanOrEqual(now().getTime());
  });

  it("cumulative clawback capped at vendorNetRwf", async () => {
    const { orderId, linesBySeller, vendorOrderIds } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    // A slice whose recorded net is below what its units add up to (commission 200, net 1,800).
    await ownerQuery(`UPDATE commerce.vendor_orders SET subtotal_rwf = 2000, commission_rwf = 200, vendor_net_rwf = 1800 WHERE id = $1`, [vendorOrderIds[0]]);
    const ids = [];
    for (let i = 0; i < 3; i += 1) {
      ids.push((await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }))).id);
    }
    const clawbacks = await ledger({ type: "RETURN_CLAWBACK" });
    // 999 - 66 = 933, then 1,000 - 67 = 933 capped to 867, then nothing is left to claw back (no zero entry).
    expect(clawbacks.map((e) => [e.returnRecordId, e.amountRwf])).toEqual([[ids[0], -933n], [ids[1], -867n]]);
    expect(clawbacks.reduce((n, e) => n + e.amountRwf, 0n)).toBe(-1_800n);
    // The shopper is still refunded every unit.
    expect((await db().refund.findMany()).reduce((n, r) => n + r.amountRwf, 0n)).toBe(2_999n + 2_000n);
  });

  it("records the return, a RETURN obligation and a requested refund allocated to it", async () => {
    const { orderId, receiptId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const view = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 2 }], { disposition: "RETURN_TO_SELLER" }));
    expect(view).toMatchObject({ dryRun: false, orderId, receiptId, reason: "FAULTY", netRwf: 1_999, deliveryRefundRwf: 2_000, refundRwf: 3_999, collectionFeeRwf: 0 });
    const stored = await db().returnRecord.findUniqueOrThrow({ where: { id: view.id! }, include: { lines: true } });
    expect(stored).toMatchObject({ receiptId, refundRwf: 3_999n, deliveryRefundRwf: 2_000n, recordedByStaffId: ops.staffId, sealedAttested: false });
    expect(stored.lines).toMatchObject([{ orderLineId: line.id, quantity: 2, firstUnit: 2, lastUnit: 3, netRwf: 1_999n, commissionRwf: 200n }]);
    const refundCase = await db().refundCase.findUniqueOrThrow({ where: { id: view.caseId! }, include: { obligations: true, refunds: { include: { allocations: true } } } });
    expect(refundCase).toMatchObject({ source: "RETURN", state: "OPEN", receiptId });
    expect(refundCase.obligations).toMatchObject([{ source: "RETURN", amountRwf: 3_999n, returnRecordId: view.id, dedupeKey: `return:${view.id}` }]);
    expect(refundCase.refunds).toMatchObject([{ id: view.refundId, state: "REQUESTED", amountRwf: 3_999n, requestedByStaffId: ops.staffId }]);
    expect(refundCase.refunds[0]!.allocations).toMatchObject([{ obligationId: refundCase.obligations[0]!.id, intendedAmountRwf: 3_999n }]);
    const audits = await db().auditEvent.findMany({ where: { action: "RETURN_ACCEPTED" } });
    expect(audits).toMatchObject([{ entityType: "return_record", entityId: view.id, actorType: "STAFF", actorId: ops.staffId, reason: "Pump broken on arrival" }]);
  });

  it("B5: a return's refund pays that return's own obligation, even when an earlier one is still open", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const first = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    const finance = await staffIdentity("FINANCE");
    const rejected = await db().refund.findUniqueOrThrow({ where: { id: first.refundId! } });
    await decideRefund(finance, rejected.id, { expectedVersion: rejected.version, decision: "REJECT", reason: "Checking with the shop" }, key(), null);

    const second = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { reason: "DAMAGED", disposition: "RETURN_TO_SELLER" }));
    expect(second.caseId).toBe(first.caseId);
    const refund = await db().refund.findFirstOrThrow({ where: { caseId: second.caseId!, state: "REQUESTED" }, include: { allocations: { include: { obligation: true } } } });
    expect(second.refundId).toBe(refund.id);
    expect(refund.allocations.map((a) => [a.obligation.dedupeKey, a.intendedAmountRwf])).toEqual([[`return:${second.id}`, 1_000n]]);
  });
});

describe("acceptReturn: collection fee", () => {
  it("change of mind needs sealed and deducts the fee", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([{ subtotalRwf: 20_000n, lines: [{ quantity: 2, unitPriceRwf: 10_000n }] }]);
    const line = linesBySeller[0]![0]!;
    const change = { reason: "CHANGE_OF_MIND" as const, disposition: "RETURN_TO_SELLER" as const, collectionFeeRwf: 1_500 };
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { ...change, sealed: false }))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await db().returnRecord.count()).toBe(0);

    const view = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { ...change, sealed: true }));
    expect(view).toMatchObject({ netRwf: 10_000, collectionFeeRwf: 1_500, deliveryRefundRwf: 0, refundRwf: 8_500, sealed: true });
    // The shopper pays the fee: the shop is charged no fee and refunds no delivery.
    expect((await ledger()).map((e) => e.type)).toEqual(["RETURN_CLAWBACK"]);
  });

  it("no delivery refund on change of mind", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const view = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { reason: "CHANGE_OF_MIND", sealed: true, disposition: "RETURN_TO_SELLER" }));
    expect(view).toMatchObject({ deliveryRefundRwf: 0, refundRwf: 999 });
    expect(await ledger({ type: "RETURN_DELIVERY_REFUND" })).toEqual([]);
    // A later faulty return is the order's first non-change-of-mind return: it refunds the delivery fee.
    const faulty = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    expect(faulty).toMatchObject({ deliveryRefundRwf: 2_000, refundRwf: 3_000 });
  });

  it("a fee at or above the returned net leaves a zero refund: no obligation, no refund, but the return and clawback stand", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([{ subtotalRwf: 3_000n, lines: [{ quantity: 2, unitPriceRwf: 1_500n }] }]);
    const line = linesBySeller[0]![0]!;
    const view = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { reason: "CHANGE_OF_MIND", sealed: true, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 2_000 }));
    expect(view).toMatchObject({ refundRwf: 0, refundId: null, caseId: null });
    expect(await db().returnRecord.count()).toBe(1);
    expect(await db().returnLine.count()).toBe(1);
    expect(await db().refundObligation.count()).toBe(0);
    expect(await db().refund.count()).toBe(0);
    expect(await ledger()).toMatchObject([{ type: "RETURN_CLAWBACK", amountRwf: -1_350n }]);
  });

  it("faulty charges the fee to the shop's ledger", async () => {
    // Two shops: nets 6,000 and 2,000 in this return, so a fee of 2,000 splits 1,500 / 500.
    const { orderId, linesBySeller, vendorOrderIds, sellerIds } = await deliveredThirdPartyOrder([
      { subtotalRwf: 12_000n, lines: [{ quantity: 2, unitPriceRwf: 6_000n }] },
      { subtotalRwf: 2_000n, lines: [{ quantity: 1, unitPriceRwf: 2_000n }] },
    ]);
    const lines = [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }, { orderLineId: linesBySeller[1]![0]!.id, quantity: 1 }];
    const view = await record(ops, input(orderId, lines, { reason: "DAMAGED", disposition: "RETURN_TO_SELLER", collectionFeeRwf: 2_000 }));
    // The shop pays the fee, so the shopper's refund is the full net plus the delivery fee.
    expect(view).toMatchObject({ netRwf: 8_000, collectionFeeRwf: 2_000, deliveryRefundRwf: 2_000, refundRwf: 10_000 });
    const fees = await ledger({ type: "RETURN_COLLECTION_FEE" });
    expect(fees.map((e) => [e.sellerId, e.vendorOrderId, e.amountRwf, e.dedupeKey]).sort()).toEqual([
      [sellerIds[0], vendorOrderIds[0], -1_500n, `return-fee:${view.id}:${vendorOrderIds[0]}`],
      [sellerIds[1], vendorOrderIds[1], -500n, `return-fee:${view.id}:${vendorOrderIds[1]}`],
    ].sort());
    expect(view.sellerCharges.map((c) => [c.vendorOrderId, c.clawbackRwf, c.collectionFeeRwf, c.deliveryRefundRwf]).sort()).toEqual([
      [vendorOrderIds[0], 5_400, 1_500, 1_500],
      [vendorOrderIds[1], 1_800, 500, 500],
    ].sort());
  });

  it("a mixed BeautyBOX and shop return: each pays its own share; BeautyBOX's share has no ledger entry", async () => {
    const mixed = await deliveredMixedOrder();
    const view = await record(ops, input(mixed.orderId, [
      { orderLineId: mixed.firstPartyLineId, quantity: 1 },
      { orderLineId: mixed.shopLineId, quantity: 1 },
    ], { collectionFeeRwf: 2_000 }));
    // Nets 15,000 and 6,000: a fee of 2,000 and a delivery refund of 2,000 each split 1,429 / 571.
    expect(view).toMatchObject({ netRwf: 21_000, collectionFeeRwf: 2_000, deliveryRefundRwf: 2_000, refundRwf: 23_000 });
    expect(view.sellerCharges).toEqual([{ vendorOrderId: mixed.shopSliceId, sellerId: mixed.shopSellerId, clawbackRwf: 5_400, collectionFeeRwf: 571, deliveryRefundRwf: 571 }]);
    const entries = await ledger();
    expect(entries.map((e) => [e.type, e.vendorOrderId, e.amountRwf]).sort()).toEqual([
      ["RETURN_CLAWBACK", mixed.shopSliceId, -5_400n],
      ["RETURN_COLLECTION_FEE", mixed.shopSliceId, -571n],
      ["RETURN_DELIVERY_REFUND", mixed.shopSliceId, -571n],
    ].sort());
    expect(await db().vendorLedgerEntry.count({ where: { vendorOrderId: mixed.firstPartySliceId } })).toBe(0);
  });

  it("first-party faulty: BeautyBOX absorbs the fee", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(1);
    const order = await db().order.findUniqueOrThrow({ where: { id: orderId } });
    const view = await record(ops, input(orderId, [{ orderLineId: lines[0]!.id, quantity: 1 }], { collectionFeeRwf: Number(order.deliveryRwf) }));
    expect(view).toMatchObject({ netRwf: 15_000, collectionFeeRwf: Number(order.deliveryRwf), deliveryRefundRwf: Number(order.effectiveDeliveryRwf), refundRwf: 15_000 + Number(order.effectiveDeliveryRwf) });
    expect(view.sellerCharges).toEqual([]);
    expect(await db().vendorLedgerEntry.count()).toBe(0);
  });

  it("refuses a fee above the order's delivery fee", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    await expect(record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { collectionFeeRwf: 2_001 }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { collectionFeeRwf: -1 }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("acceptReturn: delivery fee", () => {
  it("faulty return refunds the delivery fee once per order", async () => {
    const { orderId, linesBySeller, vendorOrderIds, sellerIds } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const first = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { reason: "WRONG_ITEM", disposition: "RETURN_TO_SELLER" }));
    const second = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { reason: "EXPIRED", disposition: "RETURN_TO_SELLER" }));
    expect(first).toMatchObject({ deliveryRefundRwf: 2_000, refundRwf: 999 + 2_000 });
    expect(second).toMatchObject({ deliveryRefundRwf: 0, refundRwf: 1_000 });
    // The third-party shop pays it for its own products.
    expect(await ledger({ type: "RETURN_DELIVERY_REFUND" })).toMatchObject([{
      sellerId: sellerIds[0], vendorOrderId: vendorOrderIds[0], returnRecordId: first.id, amountRwf: -2_000n, dedupeKey: `return-delivery:${first.id}:${vendorOrderIds[0]}`,
    }]);
  });
});

describe("acceptReturn: window and policy", () => {
  it("outside 7 days refused", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    advanceSeconds(RETURN_WINDOW_HOURS * 3_600 + 60);
    await expect(record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }]))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    // Only an ADMIN may record one outside the window.
    await expect(record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { outsideWindowReason: "Founder approved" }))).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db().returnRecord.count()).toBe(0);
  });

  it("ADMIN override with reason accepted and audited", async () => {
    const admin = await staffIdentity("ADMIN");
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    advanceSeconds(10 * 24 * 3_600);
    await expect(record(admin, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }]))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    const view = await record(admin, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { outsideWindowReason: "Courier delay, founder approved" }));
    expect(view.outsideWindowReason).toBe("Courier delay, founder approved");
    expect(await db().returnRecord.findUniqueOrThrow({ where: { id: view.id! } })).toMatchObject({ outsideWindowReason: "Courier delay, founder approved", recordedByStaffId: admin.staffId });
    const [event] = await db().auditEvent.findMany({ where: { action: "RETURN_ACCEPTED" } });
    expect(event).toMatchObject({ actorId: admin.staffId, entityId: view.id });
    expect(event!.afterSummary).toMatchObject({ outsideWindow: true, outsideWindowReason: "Courier delay, founder approved" });
  });

  it("refuses an order that is not delivered", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [bundleSeller()], state: "DISPATCHED", paid: true });
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId: seeded.orderId } });
    await expect(record(ops, input(seeded.orderId, [{ orderLineId: line.id, quantity: 1 }]))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("needs fulfillment.write and refunds.request", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    for (const role of ["SUPPORT", "FINANCE"] as const) {
      await expect(record(await staffIdentity(role), input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }]))).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("more than delivered refused", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 4 }]))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 2 }]));
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 2 }]))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // A line of another order, a repeated line and a zero quantity are refused too.
    const other = await deliveredThirdPartyOrder([bundleSeller()]);
    await expect(record(ops, input(orderId, [{ orderLineId: other.linesBySeller[0]![0]!.id, quantity: 1 }]))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }, { orderLineId: line.id, quantity: 1 }]))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 0 }]))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await db().returnRecord.count()).toBe(1);
  });

  it("two concurrent returns of the same units: the order lock lets exactly one through", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const results = await Promise.allSettled([
      record(ops, input(orderId, [{ orderLineId: line.id, quantity: 2 }], { disposition: "RETURN_TO_SELLER" })),
      record(ops, input(orderId, [{ orderLineId: line.id, quantity: 2 }], { disposition: "RETURN_TO_SELLER" })),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "VALIDATION_ERROR" } });
    expect(await db().returnLine.aggregate({ _sum: { quantity: true } })).toMatchObject({ _sum: { quantity: 2 } });
  });

  it("idempotent replay", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const value = input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" });
    const k = key();
    const first = await record(ops, value, k);
    const again = await record(ops, value, k);
    expect(again).toEqual(first);
    expect(await db().returnRecord.count()).toBe(1);
    expect(await db().refund.count()).toBe(1);
    expect(await db().refundObligation.count()).toBe(1);
    expect(await ledger()).toHaveLength(2);
    expect(await db().auditEvent.count({ where: { action: "RETURN_ACCEPTED" } })).toBe(1);
    // The same key for a different return is a conflict, not a replay.
    await expect(record(ops, { ...value, note: "Something else" }, k)).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
  });

  it("dry run computes the amounts and writes nothing", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const counts = async () => ({
      records: await db().returnRecord.count(), refunds: await db().refund.count(), cases: await db().refundCase.count(), ledger: await db().vendorLedgerEntry.count(),
      audit: await db().auditEvent.count(), keys: await db().idempotencyRecord.count(), movements: await db().inventoryMovement.count(),
    });
    const before = await counts();
    const k = key();
    const preview = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER", dryRun: true }), k);
    expect(preview).toMatchObject({ dryRun: true, id: null, refundId: null, caseId: null, netRwf: 999, deliveryRefundRwf: 2_000, refundRwf: 2_999 });
    expect(preview.lines).toMatchObject([{ firstUnit: 3, lastUnit: 3, netRwf: 999, commissionRwf: 100 }]);
    expect(preview.sellerCharges).toMatchObject([{ clawbackRwf: 899, collectionFeeRwf: 0, deliveryRefundRwf: 2_000 }]);
    expect(await counts()).toEqual(before);
    // A dry run still runs every check.
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 4 }], { dryRun: true }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    // The real return then gives the same amounts, even with the preview's key.
    const real = await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }), k);
    expect(real).toMatchObject({ dryRun: false, netRwf: 999, deliveryRefundRwf: 2_000, refundRwf: 2_999, lines: preview.lines, sellerCharges: preview.sellerCharges });
  });
});

describe("final fix wave: the delivery time that starts the window (ruling R19) and the fee wording", () => {
  /** An order delivered before the M0 build: no server-confirmed time, only the recorded delivery time. */
  async function legacyDelivered(deliveredAt: Date | null) {
    const delivered = await deliveredThirdPartyOrder([bundleSeller()]);
    await ownerQuery(`UPDATE commerce.fulfillments SET delivered_confirmed_at = NULL, delivered_at = $2 WHERE order_id = $1`, [delivered.orderId, deliveredAt]);
    return delivered;
  }
  const one = (d: Awaited<ReturnType<typeof legacyDelivered>>, extra: Partial<AcceptReturnInput> = {}) =>
    input(d.orderId, [{ orderLineId: d.linesBySeller[0]![0]!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER", ...extra });

  it("A5: with no confirmed time, the window starts at the recorded delivery time, in the command and the read", async () => {
    const deliveredAt = new Date(now().getTime() - HOUR);
    const legacy = await legacyDelivered(deliveredAt);
    const view = await getOrderReturns(ops, legacy.orderId);
    expect(view).toMatchObject({ deliveredConfirmedAt: deliveredAt.toISOString(), withinWindow: true, canRecord: true });
    expect((await record(ops, one(legacy))).id).not.toBeNull();
  });

  it("A5: with neither time, nothing can be returned and the dialog agrees", async () => {
    const legacy = await legacyDelivered(null);
    expect(await getOrderReturns(ops, legacy.orderId)).toMatchObject({ deliveredConfirmedAt: null, withinWindow: false, canRecord: false });
    const error = await record(ops, one(legacy)).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ code: "ACTION_NOT_ALLOWED", message: "This order's delivery has not been confirmed, so nothing can be returned yet." });
  });

  it("A5: the window boundary is the same from the recorded delivery time", async () => {
    // The test clock follows real time, so the order is put 10 seconds inside the window.
    const legacy = await legacyDelivered(new Date(now().getTime() - RETURN_WINDOW_HOURS * HOUR + 10_000));
    // Just under 7 days: still open.
    expect(await getOrderReturns(ops, legacy.orderId)).toMatchObject({ withinWindow: true, canRecord: true });
    expect((await record(ops, one(legacy, { dryRun: true }))).dryRun).toBe(true);
    // 20 seconds later it is just over 7 days: closed, for both the command and the dialog.
    advanceSeconds(20);
    expect(await getOrderReturns(ops, legacy.orderId)).toMatchObject({ withinWindow: false, canRecord: false });
    await expect(record(ops, one(legacy))).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
  });

  it("M1: the command and the read address the primary fulfillment (order_id, sequence = 1)", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const reads = async (fn: () => Promise<unknown>) => {
      const { queries, error } = await captureSql(fn);
      expect(error).toBeUndefined();
      return queries.map((q) => q.query).filter((q) => /FROM "?commerce"?\."?fulfillments"?/.test(q));
    };
    const commandReads = await reads(() => record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER", dryRun: true })));
    const viewReads = await reads(() => getOrderReturns(ops, orderId));
    for (const q of [...commandReads, ...viewReads]) expect(q).toMatch(/"?sequence"?\s*=/);
    expect(commandReads.length).toBeGreaterThan(0);
    expect(viewReads.length).toBeGreaterThan(0);
  });

  it("A1: the collection fee cap is written as RWF 2,000", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const error = await record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { collectionFeeRwf: 2_001 })).then(() => null, (e: unknown) => e);
    expect(error).toMatchObject({ code: "VALIDATION_ERROR", message: "The collection fee can be at most the order's delivery fee (RWF 2,000)." });
  });
});

describe("acceptReturn: stock disposition", () => {
  it("restock writes one RETURN_ACCEPTED into the original lot", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(1);
    const [allocation] = await db().allocation.findMany({ where: { orderLineId: lines[0]!.id } });
    const lotBefore = await db().inventoryLot.findUniqueOrThrow({ where: { id: allocation!.lotId } });
    // RETURN_TO_SELLER is for a shop's goods only.
    await expect(record(ops, input(orderId, [{ orderLineId: lines[0]!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await record(ops, input(orderId, [{ orderLineId: lines[0]!.id, quantity: 1 }], { reason: "CHANGE_OF_MIND", sealed: true, disposition: "RESTOCK" }));
    const movements = await db().inventoryMovement.findMany({ where: { type: "RETURN_ACCEPTED" } });
    expect(movements).toMatchObject([{ lotId: allocation!.lotId, onHandDelta: 1, reservedDelta: 0, committedDelta: 0, orderId }]);
    const lotAfter = await db().inventoryLot.findUniqueOrThrow({ where: { id: allocation!.lotId } });
    expect(lotAfter.quantityOnHand).toBe(lotBefore.quantityOnHand + 1);
  });

  it("restock across returns fills the original lots, lowest lot id first", async () => {
    // 5 cleansers are more than either lot holds alone (4 and 6), so the line is allocated from both.
    const { orderId, lines } = await deliveredFirstPartyOrder(5);
    const allocations = await db().allocation.findMany({ where: { orderLineId: lines[0]!.id }, orderBy: { lotId: "asc" } });
    expect(allocations).toHaveLength(2);
    const [low, high] = allocations as [typeof allocations[0], typeof allocations[0]];
    const first = await record(ops, input(orderId, [{ orderLineId: lines[0]!.id, quantity: 3 }], { disposition: "RESTOCK" }));
    await record(ops, input(orderId, [{ orderLineId: lines[0]!.id, quantity: 2 }], { disposition: "RESTOCK" }));
    const movements = await db().inventoryMovement.findMany({ where: { type: "RETURN_ACCEPTED" }, orderBy: { occurredAt: "asc" } });
    // The first return fills the lowest lot id first.
    const firstMovements = movements.filter((m) => m.dedupeKey?.startsWith(`return:${first.id}:`));
    expect(firstMovements.find((m) => m.lotId === low.lotId)?.onHandDelta).toBe(Math.min(low.quantity, 3));
    const byLot = new Map<string, number>();
    for (const m of movements) byLot.set(m.lotId, (byLot.get(m.lotId) ?? 0) + m.onHandDelta);
    // Across both returns, every unit goes back to the lot it was allocated from.
    expect([...byLot.entries()].sort()).toEqual([[low.lotId, low.quantity], [high.lotId, high.quantity]].sort());
  });

  it("third-party return never changes stock", async () => {
    const { orderId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const line = linesBySeller[0]![0]!;
    const lots = () => db().inventoryLot.findMany({ orderBy: { id: "asc" } });
    const before = { lots: await lots(), movements: await db().inventoryMovement.count() };
    // RESTOCK is for BeautyBOX's own goods only.
    await expect(record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RESTOCK" }))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    await record(ops, input(orderId, [{ orderLineId: line.id, quantity: 1 }], { disposition: "WRITE_OFF" }));
    expect({ lots: await lots(), movements: await db().inventoryMovement.count() }).toEqual(before);
  });
});

describe("acceptReturn: slices that did not earn (ruling R9)", () => {
  it("posts no seller entries for a slice skipped at delivery, still refunds the shopper and audits the skip", async () => {
    const seeded = await seedThirdPartyOrder({ sellers: [bundleSeller(), bundleSeller()], state: "DISPATCHED", paid: true });
    const [skippedId, earnedId] = seeded.vendorOrderIds as [string, string];
    await db().vendorOrder.update({ where: { id: skippedId }, data: { state: "ACCEPTED" } });
    await command(seeded.orderId, { action: "CONFIRM_DELIVERY", reason: "Delivered", occurredAt: new Date().toISOString(), confirmationReference: "Signed" });
    const lines = await db().orderLine.findMany({ where: { orderId: seeded.orderId }, include: { variant: { include: { product: true } } } });
    const lineOf = (sellerId: string) => lines.find((l) => l.variant.product.sellerId === sellerId)!;

    const view = await record(ops, input(seeded.orderId, [
      { orderLineId: lineOf(seeded.sellerIds[0]!).id, quantity: 1 },
      { orderLineId: lineOf(seeded.sellerIds[1]!).id, quantity: 1 },
    ], { disposition: "RETURN_TO_SELLER", collectionFeeRwf: 1_000 }));
    expect(view).toMatchObject({ netRwf: 1_998, deliveryRefundRwf: 2_000, refundRwf: 3_998 });
    const entries = await ledger();
    expect(new Set(entries.map((e) => e.vendorOrderId))).toEqual(new Set([earnedId]));
    expect(entries.map((e) => [e.type, e.amountRwf]).sort()).toEqual([["RETURN_CLAWBACK", -899n], ["RETURN_COLLECTION_FEE", -500n], ["RETURN_DELIVERY_REFUND", -1_000n]].sort());
    expect(await db().auditEvent.findMany({ where: { action: "RETURN_LEDGER_SKIPPED" } })).toMatchObject([{ entityType: "vendor_order", entityId: skippedId }]);
  });
});

describe("acceptReturn: refund headroom used by goodwill (ruling R11)", () => {
  it("goodwill used part of the headroom: the return is recorded with a platform shortfall", async () => {
    const mixed = await deliveredMixedOrder();
    expect(mixed.totalRwf).toBe(23_000n);
    const goodwill = await approvedGoodwill(mixed.orderId, mixed.receiptId, 2_000);
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");

    // The whole order comes back faulty: the shop's line to the shop, BeautyBOX's line to the shelf.
    const toShop = await record(ops, input(mixed.orderId, [{ orderLineId: mixed.shopLineId, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    expect(toShop).toMatchObject({ refundRwf: 8_000, shortfallRwf: 0 });
    const lotBefore = await db().inventoryLot.findUniqueOrThrow({ where: { id: mixed.lotId } });
    const restocked = await record(ops, input(mixed.orderId, [{ orderLineId: mixed.firstPartyLineId, quantity: 1 }], { disposition: "RESTOCK" }));
    // 23,000 collected, 2,000 goodwill and 8,000 already refunded: 13,000 is left for the 15,000 owed.
    expect(restocked).toMatchObject({ refundRwf: 15_000, shortfallRwf: 2_000, caseId: toShop.caseId });
    expect(await db().refund.findUniqueOrThrow({ where: { id: restocked.refundId! } })).toMatchObject({ amountRwf: 13_000n, state: "REQUESTED" });
    const shortfall = await db().refundObligation.findUniqueOrThrow({ where: { dedupeKey: `return:${restocked.id}:shortfall` } });
    expect(shortfall).toMatchObject({ source: "SHORTFALL_PLATFORM", amountRwf: 2_000n, platformFundedRwf: 2_000n, caseId: restocked.caseId });
    expect(await db().refundObligation.findUniqueOrThrow({ where: { dedupeKey: `return:${restocked.id}` } })).toMatchObject({ source: "RETURN", amountRwf: 15_000n });
    expect(await db().auditEvent.count({ where: { action: "REFUND_SHORTFALL_RECORDED", entityId: shortfall.id } })).toBe(1);
    // The clawback and the restock stand.
    expect(await ledger({ type: "RETURN_CLAWBACK" })).toMatchObject([{ vendorOrderId: mixed.shopSliceId, amountRwf: -5_400n }]);
    expect(await db().inventoryMovement.findMany({ where: { type: "RETURN_ACCEPTED" } })).toMatchObject([{ lotId: mixed.lotId, onHandDelta: 1 }]);
    expect((await db().inventoryLot.findUniqueOrThrow({ where: { id: mixed.lotId } })).quantityOnHand).toBe(lotBefore.quantityOnHand + 1);

    // The case closes once both refunds succeed and are verified: the shortfall is platform-funded.
    expect((await approveAndSettle(toShop.refundId!)).state).toBe("SUCCEEDED");
    expect((await db().refundCase.findUniqueOrThrow({ where: { id: restocked.caseId! } })).state).toBe("OPEN");
    expect((await approveAndSettle(restocked.refundId!)).state).toBe("SUCCEEDED");
    expect(await db().refundAllocation.findMany({ where: { refundId: restocked.refundId! } })).toMatchObject([{ intendedAmountRwf: 13_000n, verifiedAmountRwf: 13_000n }]);
    expect((await db().refundCase.findUniqueOrThrow({ where: { id: restocked.caseId! } })).state).toBe("CLOSED");
  });

  it("goodwill used the whole receipt: the return opens a case with only a shortfall and no Refund", async () => {
    const { orderId, receiptId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    const goodwill = await approvedGoodwill(orderId, receiptId!, 4_999);
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    const refundsBefore = await db().refund.count();

    const view = await record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 1 }], { disposition: "RETURN_TO_SELLER" }));
    expect(view).toMatchObject({ refundRwf: 2_999, shortfallRwf: 2_999, refundId: null });
    expect(view.caseId).not.toBeNull();
    expect(await db().refund.count()).toBe(refundsBefore);
    const obligations = await db().refundObligation.findMany({ where: { caseId: view.caseId! }, orderBy: { createdAt: "asc" } });
    expect(obligations.map((o) => [o.source, o.amountRwf, o.platformFundedRwf]).sort()).toEqual([["RETURN", 2_999n, 0n], ["SHORTFALL_PLATFORM", 2_999n, 2_999n]].sort());
    // Nothing is left for pawaPay to pay, so the case has no refund to wait for.
    expect((await db().refundCase.findUniqueOrThrow({ where: { id: view.caseId! } })).state).toBe("CLOSED");
    expect(await ledger({ type: "RETURN_CLAWBACK" })).toMatchObject([{ amountRwf: -899n }]);
  });

  it("an in-flight goodwill refund does not block a return", async () => {
    const { orderId, receiptId, linesBySeller } = await deliveredThirdPartyOrder([bundleSeller()]);
    // Approved and queued, never settled: it holds 2,000 of the 4,999 receipt.
    const goodwill = await approvedGoodwill(orderId, receiptId!, 2_000);
    expect((await db().refund.findUniqueOrThrow({ where: { id: goodwill.id } })).state).toBe("QUEUED");

    const view = await record(ops, input(orderId, [{ orderLineId: linesBySeller[0]![0]!.id, quantity: 2 }], { disposition: "RETURN_TO_SELLER" }));
    // 1,999 + 2,000 delivery owed; 2,999 is what the receipt can still pay.
    expect(view).toMatchObject({ refundRwf: 3_999, shortfallRwf: 1_000 });
    expect(await db().refund.findUniqueOrThrow({ where: { id: view.refundId! } })).toMatchObject({ amountRwf: 2_999n, state: "REQUESTED" });
    expect(await db().returnRecord.count()).toBe(1);
    expect(await db().auditEvent.count({ where: { action: "REFUND_RESIDUAL_DEFERRED" } })).toBe(0);
  });
});

// ---- Task 10: the staff route (GET the returnable units, POST a return or a dry run) -------------

function routeRequest(method: "GET" | "POST", orderId: string, staff: StaffIdentity, body?: unknown, idempotencyKey = key()) {
  const origin = process.env.APP_ORIGIN!;
  const headers: Record<string, string> = { origin, "x-test-staff": `${staff.authUserId}:aal2` };
  if (method === "POST") {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = idempotencyKey;
  }
  return new NextRequest(`${origin}/api/v1/staff/orders/${orderId}/returns`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const routeBody = (lines: { orderLineId: string; quantity: number }[], extra: Record<string, unknown> = {}) => ({
  lines, reason: "FAULTY", sealed: false, disposition: "WRITE_OFF", collectionFeeRwf: 0, note: "Pump broken on arrival", ...extra,
});

describe("Staff returns route (Task 10)", () => {
  it("route refuses SUPPORT", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(2);
    const support = await staffIdentity("SUPPORT");
    const post = await postReturn(routeRequest("POST", orderId, support, routeBody([{ orderLineId: lines[0]!.id, quantity: 1 }])), params({ orderId }));
    expect(post.status).toBe(403);
    expect(await db().returnRecord.count()).toBe(0);
    // SUPPORT may read orders, so it may read what is returnable; it cannot record anything.
    const get = await getReturns(routeRequest("GET", orderId, support), params({ orderId }));
    expect(get.status).toBe(200);
  });

  it("route rejects unknown fields", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(2);
    const res = await postReturn(routeRequest("POST", orderId, ops, routeBody([{ orderLineId: lines[0]!.id, quantity: 1 }], { refundRwf: 1 })), params({ orderId }));
    expect(res.status).toBe(422);
    const nested = await postReturn(routeRequest("POST", orderId, ops, routeBody([{ orderLineId: lines[0]!.id, quantity: 1, extra: true } as never])), params({ orderId }));
    expect(nested.status).toBe(422);
    expect(await db().returnRecord.count()).toBe(0);
  });

  it("dryRun writes nothing", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(2);
    const before = { audit: await db().auditEvent.count(), keys: await db().idempotencyRecord.count(), refunds: await db().refund.count(), movements: await db().inventoryMovement.count() };
    const res = await postReturn(routeRequest("POST", orderId, ops, routeBody([{ orderLineId: lines[0]!.id, quantity: 1 }], { dryRun: true })), params({ orderId }));
    expect(res.status).toBe(200);
    const preview = await res.json();
    expect(preview).toMatchObject({ id: null, dryRun: true, reason: "FAULTY", refundRwf: expect.any(Number), shortfallRwf: 0 });
    expect(preview.refundRwf).toBeGreaterThan(0);
    expect(await db().returnRecord.count()).toBe(0);
    expect({ audit: await db().auditEvent.count(), keys: await db().idempotencyRecord.count(), refunds: await db().refund.count(), movements: await db().inventoryMovement.count() }).toEqual(before);

    // The recorded return refunds exactly what the preview said.
    const real = await postReturn(routeRequest("POST", orderId, ops, routeBody([{ orderLineId: lines[0]!.id, quantity: 1 }])), params({ orderId }));
    expect(real.status).toBe(201);
    expect(await real.json()).toMatchObject({ dryRun: false, refundRwf: preview.refundRwf, shortfallRwf: preview.shortfallRwf });
  });

  it("GET lists what can still be returned and the returns already recorded", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(3);
    const first = await postReturn(routeRequest("POST", orderId, ops, routeBody([{ orderLineId: lines[0]!.id, quantity: 2 }])), params({ orderId }));
    expect(first.status).toBe(201);
    const res = await getReturns(routeRequest("GET", orderId, ops), params({ orderId }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ orderId, state: "DELIVERED", withinWindow: true, canRecord: true, lines: [{ orderLineId: lines[0]!.id, quantity: 3, returnedQuantity: 2, returnableQuantity: 1, sellerType: "FIRST_PARTY" }] });
    expect(body.returns).toHaveLength(1);
    expect(body.returns[0]).toMatchObject({ reason: "FAULTY", disposition: "WRITE_OFF", shortfallRwf: 0, lines: [{ orderLineId: lines[0]!.id, quantity: 2 }] });
    expect(body.deliveredConfirmedAt).toEqual(expect.any(String));
  });

  it("GET shows the part BeautyBOX paid directly when goodwill used the headroom", async () => {
    const mixed = await deliveredMixedOrder();
    const goodwill = await approvedGoodwill(mixed.orderId, mixed.receiptId, 2_000);
    expect((await settleRefund(goodwill.id)).state).toBe("SUCCEEDED");
    const toShop = await postReturn(routeRequest("POST", mixed.orderId, ops, routeBody([{ orderLineId: mixed.shopLineId, quantity: 1 }], { disposition: "RETURN_TO_SELLER" })), params({ orderId: mixed.orderId }));
    expect(toShop.status).toBe(201);
    const shelf = await postReturn(routeRequest("POST", mixed.orderId, ops, routeBody([{ orderLineId: mixed.firstPartyLineId, quantity: 1 }], { disposition: "RESTOCK" })), params({ orderId: mixed.orderId }));
    expect(shelf.status).toBe(201);
    expect(await shelf.json()).toMatchObject({ refundRwf: 15_000, shortfallRwf: 2_000 });
    const body = await (await getReturns(routeRequest("GET", mixed.orderId, ops), params({ orderId: mixed.orderId }))).json();
    expect(body.returns).toHaveLength(2);
    expect(body.returns.map((r: { refundRwf: number; shortfallRwf: number }) => [r.refundRwf, r.shortfallRwf])).toEqual([[8_000, 0], [15_000, 2_000]]);
  });

  it("GET says the window has passed after 7 days", async () => {
    const { orderId } = await deliveredFirstPartyOrder(1);
    advanceSeconds(RETURN_WINDOW_HOURS * 3_600 + 60);
    const body = await (await getReturns(routeRequest("GET", orderId, ops), params({ orderId }))).json();
    expect(body).toMatchObject({ withinWindow: false, canRecord: false });
    const admin = await staffIdentity("ADMIN");
    expect(await (await getReturns(routeRequest("GET", orderId, admin), params({ orderId }))).json()).toMatchObject({ withinWindow: false, canRecord: true });
  });

  it("a replayed POST returns the first return", async () => {
    const { orderId, lines } = await deliveredFirstPartyOrder(2);
    const idem = key();
    const body = routeBody([{ orderLineId: lines[0]!.id, quantity: 1 }]);
    const a = await (await postReturn(routeRequest("POST", orderId, ops, body, idem), params({ orderId }))).json();
    const b = await (await postReturn(routeRequest("POST", orderId, ops, body, idem), params({ orderId }))).json();
    expect(b.id).toBe(a.id);
    expect(await db().returnRecord.count()).toBe(1);
  });
});
