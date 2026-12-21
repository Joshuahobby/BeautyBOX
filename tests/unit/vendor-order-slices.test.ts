import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { OrderState, VendorOrderState } from "@/generated/prisma/enums";
import { canMoveSlice, firstPartySliceState, planSlices, vendorOrderReference } from "@/modules/orders/vendor-orders";

// Vendor Order slices (Phase 2 M2a): pure planning, the slice reference format, the
// order-state-to-slice-state mapping (DR-156), the slice transition table and the DR-011
// lock position of vendor_orders.

const SHOP = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

describe("planSlices", () => {
  it("plans one first-party slice with the summed subtotal and line count", () => {
    const plan = planSlices(
      [
        { sellerId: SHOP, lineTotalRwf: 15000n },
        { sellerId: SHOP, lineTotalRwf: 24000n },
        { sellerId: SHOP, lineTotalRwf: 500n },
      ],
      SHOP,
    );
    expect(plan).toEqual([{ sellerId: SHOP, sliceIndex: 1, subtotalRwf: 39500n, lineCount: 3 }]);
  });

  it("refuses a line from another seller while slices are first-party only", () => {
    const lines = [
      { sellerId: SHOP, lineTotalRwf: 15000n },
      { sellerId: OTHER, lineTotalRwf: 12000n },
    ];
    expect(() => planSlices(lines, SHOP)).toThrow(expect.objectContaining({ code: "ACTION_NOT_ALLOWED" }));
    expect(() => planSlices([{ sellerId: OTHER, lineTotalRwf: 12000n }], SHOP)).toThrow(
      expect.objectContaining({ code: "ACTION_NOT_ALLOWED" }),
    );
  });
});

describe("vendorOrderReference", () => {
  it("builds the reference BB-XXXX-XXXX-R2-1", () => {
    const reference = vendorOrderReference("BB-7KQ2-M9XA", 2, 1);
    expect(reference).toBe("BB-7KQ2-M9XA-R2-1");
    // The same pattern as the vendor_orders_reference_format CHECK.
    expect(reference).toMatch(/^BB-[2-9A-HJKMNP-TV-Z]{4}-[2-9A-HJKMNP-TV-Z]{4}-R[1-9][0-9]*-[1-9][0-9]*$/);
  });

  it("rejects revision 0 and slice 0", () => {
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 0, 1)).toThrow(RangeError);
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 1, 0)).toThrow(RangeError);
    expect(() => vendorOrderReference("BB-7KQ2-M9XA", 1.5, 1)).toThrow(RangeError);
  });
});

describe("firstPartySliceState", () => {
  it("maps every OrderState to the spec slice state", () => {
    const expected: Record<OrderState, VendorOrderState> = {
      AWAITING_PAYMENT: "AWAITING_PAYMENT",
      PAID: "ACCEPTED",
      PREPARING: "ACCEPTED",
      ON_HOLD: "ON_HOLD",
      DISPATCHED: "IN_TRANSIT",
      DELIVERED: "DELIVERED",
      CANCELLED: "CANCELLED_BEFORE_PICKUP",
    };
    expect(Object.keys(expected).sort()).toEqual(Object.values(OrderState).sort());
    for (const state of Object.values(OrderState)) {
      expect(firstPartySliceState({ state })).toBe(expected[state]);
    }
  });

  it("never maps a first-party payment to PAID_PENDING_ACCEPT", () => {
    const mapped = Object.values(OrderState).map((state) => firstPartySliceState({ state }));
    expect(mapped).not.toContain("PAID_PENDING_ACCEPT");
    // The mirrored path of a payment is allowed in one step.
    expect(canMoveSlice("AWAITING_PAYMENT", "ACCEPTED")).toBe(true);
  });
});

describe("canMoveSlice", () => {
  it("refuses moves out of DELIVERED and CANCELLED_BEFORE_PICKUP", () => {
    for (const from of ["DELIVERED", "CANCELLED_BEFORE_PICKUP"] as const) {
      for (const to of Object.values(VendorOrderState)) {
        if (to !== from) expect(canMoveSlice(from, to)).toBe(false);
      }
    }
  });

  it("allows ON_HOLD back to ACCEPTED", () => {
    expect(canMoveSlice("ON_HOLD", "ACCEPTED")).toBe(true);
    expect(canMoveSlice("ACCEPTED", "ON_HOLD")).toBe(true);
  });

  it("allows every move the first-party mirror makes between reachable order states", () => {
    // Order transitions: payment (applied, stock hold, amount review), preparation,
    // manual hold, resume, hand-over, delivery and cancellation before hand-over.
    const orderMoves: [OrderState, OrderState][] = [
      ["AWAITING_PAYMENT", "PAID"], ["AWAITING_PAYMENT", "ON_HOLD"], ["AWAITING_PAYMENT", "CANCELLED"],
      ["ON_HOLD", "PAID"], ["ON_HOLD", "PREPARING"], ["ON_HOLD", "CANCELLED"],
      ["PAID", "PREPARING"], ["PAID", "ON_HOLD"], ["PAID", "CANCELLED"],
      ["PREPARING", "ON_HOLD"], ["PREPARING", "DISPATCHED"], ["PREPARING", "CANCELLED"],
      ["DISPATCHED", "DELIVERED"],
    ];
    for (const [from, to] of orderMoves) {
      const a = firstPartySliceState({ state: from });
      const b = firstPartySliceState({ state: to });
      if (a !== b) expect(canMoveSlice(a, b), `${from} -> ${to}`).toBe(true);
    }
  });

  it("refuses to go backwards along the delivery path", () => {
    expect(canMoveSlice("IN_TRANSIT", "ACCEPTED")).toBe(false);
    expect(canMoveSlice("ACCEPTED", "AWAITING_PAYMENT")).toBe(false);
    expect(canMoveSlice("IN_TRANSIT", "CANCELLED_BEFORE_PICKUP")).toBe(false);
  });
});

describe("DR-011 lock position of vendor_orders", () => {
  const source = (file: string) => fs.readFileSync(path.resolve(process.cwd(), file), "utf8");
  /** The text of one top-level function, from its declaration to its closing brace. */
  function body(file: string, name: string) {
    const text = source(file);
    const start = text.indexOf(`async function ${name}(`);
    expect(start, `${name} in ${file}`).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf("\n}\n", start));
  }

  it("locks vendor_orders after orders and before payment_attempts", () => {
    const payment = body("src/modules/payments/outcomes.ts", "lockPaymentAggregate");
    const orders = payment.search(/commerce\.orders WHERE id = .* FOR UPDATE/);
    const slices = payment.indexOf("lockVendorOrders(");
    const attempts = payment.search(/commerce\.payment_attempts WHERE id = .* FOR UPDATE/);
    expect(orders).toBeGreaterThanOrEqual(0);
    expect(attempts).toBeGreaterThanOrEqual(0);
    expect(slices).toBeGreaterThan(orders);
    expect(slices).toBeLessThan(attempts);

    // Order commands lock through the shared M3a helper (lockOrder delegates to it).
    const aggregate = body("src/modules/shared/locks.ts", "lockOrderAggregate");
    const aggregateOrders = aggregate.search(/commerce\.orders WHERE id = .* FOR UPDATE/);
    expect(aggregateOrders).toBeGreaterThanOrEqual(0);
    expect(aggregate.indexOf("lockVendorOrders(")).toBeGreaterThan(aggregateOrders);
    expect(aggregate).not.toMatch(/payment_attempts/);
    expect(source("src/modules/fulfillment/commands.ts")).toMatch(/^const lockOrder = lockOrderAggregate;$/m);
  });
});
