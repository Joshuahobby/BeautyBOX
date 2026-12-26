import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/server/db";
import { POST as recordRoute } from "@/app/api/v1/staff/refund-obligations/[obligationId]/payment/route";
import { countUnpaidDirectRefunds, listOrderDirectRefunds, listUnpaidDirectRefunds, recordDirectRefund } from "@/modules/refunds/direct";
import { decideRefund, requestRefund } from "@/modules/refunds/refunds";
import { refundNews } from "@/modules/returns/requests";
import { acceptReturn } from "@/modules/returns/returns";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { attentionCounts } from "@/modules/staff/overview";
import { hasNonTransactionalSql } from "../../scripts/lib/ops-target";
import { key, ownerQuery, resetDatabase, seedShop } from "./harness";
import { params, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";

// DR-208: Finance records that BeautyBOX has paid a shopper directly what the payment could no longer refund.

let finance: StaffIdentity;
let ops: StaffIdentity;
beforeEach(async () => {
  await resetDatabase();
  await seedShop();
  finance = await staffIdentity("FINANCE");
  ops = await staffIdentity("OPERATIONS");
});

/** A faulty item comes back after goodwill used all of the payment, so BeautyBOX owes the shopper all of it. */
async function owedDirectly() {
  const seeded = await seedThirdPartyOrder({ sellers: [{ subtotalRwf: 5_000n, lines: [{ quantity: 1, unitPriceRwf: 5_000n }] }], state: "DELIVERED", paid: true });
  const { orderId } = seeded;
  const receipt = await db().paymentReceipt.findFirstOrThrow({ where: { orderId } });
  const goodwill = await requestRefund(finance, { orderId, receiptId: receipt.id, amountRwf: Number(receipt.verifiedAmountRwf), reason: "Goodwill" }, key(), null);
  await decideRefund(finance, goodwill.id, { expectedVersion: goodwill.version, decision: "APPROVE", reason: "ok" }, key(), null);
  const line = await db().orderLine.findFirstOrThrow({ where: { orderId } });
  const request = await db().returnRequest.create({
    data: { orderId, reason: "FAULTY", sealed: false, details: "", lines: { create: [{ orderLineId: line.id, quantity: 1 }] } },
  });
  await acceptReturn(ops, {
    orderId, lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "RETURN_TO_SELLER", collectionFeeRwf: 0, note: "Broken pump", returnRequestId: request.id,
  }, key(), null);
  const obligation = await db().refundObligation.findFirstOrThrow({ where: { orderId, source: "SHORTFALL_PLATFORM" } });
  return { orderId, requestId: request.id, obligation };
}
const PAID = { reference: "MOMO-778899", note: "Sent by MoMo" };

describe("recording a direct payment", () => {
  it("takes it off the list, says so on the order and to the shopper, and is audited", async () => {
    const { orderId, requestId, obligation } = await owedDirectly();
    const amountRwf = Number(obligation.amountRwf);
    expect(await listUnpaidDirectRefunds(finance, 25)).toMatchObject([{ id: obligation.id, orderId, amountRwf, payment: null }]);
    expect((await attentionCounts(true, now())).directRefunds).toBe(1);
    expect((await attentionCounts(false, now())).directRefunds).toBe(0);
    expect((await refundNews([requestId])).get(requestId)).toMatchObject({ direct: true, directPaid: false });
    const refunds = await db().refund.findMany({ orderBy: { id: "asc" } });

    const recorded = await recordDirectRefund(finance, obligation.id, PAID, key(), null);
    expect(recorded).toMatchObject({ id: obligation.id, orderId, amountRwf, payment: { ...PAID, recordedAt: expect.any(String) } });
    expect([await countUnpaidDirectRefunds(), await listUnpaidDirectRefunds(finance, 25)]).toEqual([0, []]);
    expect(await listOrderDirectRefunds(finance, orderId)).toEqual([recorded]);
    expect((await refundNews([requestId])).get(requestId)).toMatchObject({ direct: true, directPaid: true });
    expect(await db().auditEvent.findMany({ where: { action: "DIRECT_REFUND_RECORDED" } })).toMatchObject([
      { entityType: "refund_obligation", entityId: obligation.id, actorId: finance.staffId, reason: PAID.note, afterSummary: { orderId, amountRwf, reference: PAID.reference } },
    ]);
    // It moves no money.
    expect(await db().refund.findMany({ orderBy: { id: "asc" } })).toEqual(refunds);
  });

  it("happens once: the same request again gives the same answer, another one is refused", async () => {
    const { obligation } = await owedDirectly();
    const once = key();
    const first = await recordDirectRefund(finance, obligation.id, PAID, once, null);
    expect(await recordDirectRefund(finance, obligation.id, PAID, once, null)).toEqual(first);
    await expect(recordDirectRefund(finance, obligation.id, { ...PAID, reference: "MOMO-2" }, key(), null)).rejects.toMatchObject({ code: "ACTION_NOT_ALLOWED" });
    expect(await db().directRefundPayment.count()).toBe(1);
  });

  it("happens once when two people record it at the same moment", async () => {
    const { obligation } = await owedDirectly();
    const admin = await staffIdentity("ADMIN");
    const results = await Promise.allSettled([finance, admin].map((staff) => recordDirectRefund(staff, obligation.id, PAID, key(), null)));
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "ACTION_NOT_ALLOWED" } });
    expect([await db().directRefundPayment.count(), await db().auditEvent.count({ where: { action: "DIRECT_REFUND_RECORDED" } })]).toEqual([1, 1]);
  });

  it("refuses other roles, other obligations and private details", async () => {
    const { orderId, obligation } = await owedDirectly();
    await expect(recordDirectRefund(ops, obligation.id, PAID, key(), null)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(recordDirectRefund(finance, randomUUID(), PAID, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const owed = await db().refundObligation.findFirstOrThrow({ where: { orderId, source: "RETURN" } });
    await expect(recordDirectRefund(finance, owed.id, PAID, key(), null)).rejects.toMatchObject({ code: "NOT_FOUND" });
    for (const input of [{ ...PAID, reference: " " }, { ...PAID, note: " " }, { ...PAID, reference: "0788 123 456" }, { ...PAID, reference: "9".repeat(121) }, { ...PAID, note: "Sent to 0788123456" }]) {
      await expect(recordDirectRefund(finance, obligation.id, input, key(), null)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(await db().directRefundPayment.count()).toBe(0);
  });

  it("answers over HTTP to Finance from this site only", async () => {
    const { obligation } = await owedDirectly();
    const send = (staff: StaffIdentity, body: unknown, origin = process.env.APP_ORIGIN!, id = obligation.id) => recordRoute(new NextRequest(`${process.env.APP_ORIGIN}/api/v1/staff/refund-obligations/${id}/payment`, {
      method: "POST", body: JSON.stringify(body),
      headers: { origin, "x-test-staff": `${staff.authUserId}:aal2`, "content-type": "application/json", "idempotency-key": key() },
    }), params({ obligationId: id }));
    expect((await send(ops, PAID)).status).toBe(403);
    expect((await send(finance, PAID, "https://elsewhere.example")).status).toBe(403);
    expect((await send(finance, { ...PAID, amountRwf: 1 })).status).toBe(422);
    expect((await send(finance, PAID, undefined, "nonsense")).status).toBe(404);
    const ok = await send(finance, PAID);
    expect([ok.status, await ok.json()]).toEqual([200, expect.objectContaining({ id: obligation.id, payment: expect.objectContaining(PAID) })]);
    expect((await send(finance, PAID)).status).toBe(409);
  });
});

describe("migration 20261230000000_phase2_m4_direct_refunds", () => {
  const insert = (obligationId: string, amount: bigint) => ownerQuery(
    "INSERT INTO commerce.direct_refund_payments (obligation_id, amount_rwf, reference, note, recorded_by_staff_id) VALUES ($1, $2, 'R', 'N', $3)", [obligationId, amount.toString(), finance.staffId],
  );

  it("runs in one transaction and only adds", () => {
    const sql = readFileSync("prisma/migrations/20261230000000_phase2_m4_direct_refunds/migration.sql", "utf8");
    expect(hasNonTransactionalSql(sql)).toBe(false);
    expect(sql).not.toMatch(/\bDROP\b|ALTER TABLE/);
  });

  it("takes only the whole of a platform shortfall, once, and never changes it", async () => {
    const { orderId, obligation } = await owedDirectly();
    const owed = await db().refundObligation.findFirstOrThrow({ where: { orderId, source: "RETURN" } });
    await expect(insert(owed.id, owed.amountRwf)).rejects.toMatchObject({ code: "23514" });
    await expect(insert(obligation.id, obligation.amountRwf - 1n)).rejects.toMatchObject({ code: "23514" });
    await insert(obligation.id, obligation.amountRwf);
    await expect(insert(obligation.id, obligation.amountRwf)).rejects.toMatchObject({ code: "23505" });
    await expect(ownerQuery("UPDATE commerce.direct_refund_payments SET note = 'Other'")).rejects.toThrow();
    await expect(ownerQuery("DELETE FROM commerce.direct_refund_payments")).rejects.toThrow();
  });

  it("lets the app only read and add", async () => {
    const { rows } = await ownerQuery(
      "SELECT p, has_table_privilege('beautybox_runtime', 'commerce.direct_refund_payments', p) AS ok FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) p",
    );
    expect(Object.fromEntries(rows.map((r: { p: string; ok: boolean }) => [r.p, r.ok]))).toEqual({ SELECT: true, INSERT: true, UPDATE: false, DELETE: false, TRUNCATE: false });
  });
});
