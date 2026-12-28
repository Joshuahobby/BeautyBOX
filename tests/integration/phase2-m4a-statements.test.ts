import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import * as staffCsvRoute from "@/app/api/v1/staff/vendors/[sellerId]/statements/[month]/csv/route";
import * as monthsRoute from "@/app/api/v1/vendor/statements/route";
import * as statementRoute from "@/app/api/v1/vendor/statements/[month]/route";
import * as csvRoute from "@/app/api/v1/vendor/statements/[month]/csv/route";
import { sellerBalances } from "@/modules/ledger/ledger";
import { getStatement, kigaliMonthRange, listStatementMonths, type SellerStatement, type StatementMonth } from "@/modules/ledger/statements";
import { approvePayout, reservePayout, resolvePayout, type PayoutView } from "@/modules/payouts/payouts";
import { acceptReturn } from "@/modules/returns/returns";
import { now } from "@/modules/shared/clock";
import type { StaffIdentity } from "@/modules/staff/identity";
import { encryptField } from "@/server/crypto";
import { db, setDbForTests, transaction, type Db } from "@/server/db";
import { advanceSeconds, expectDomainError, key, ownerQuery, resetDatabase, seedShop, type Shop } from "./harness";
import { approvedVendor, call, captureSql, explainPlan, planReadsIndex, seedThirdPartyOrder, staffIdentity } from "./vendor-helpers";

// Phase 2 M4a Task 4: a shop's monthly statement, computed on request from the append-only seller
// ledger by Kigali calendar month. Synthetic data on the real PostgreSQL test database only.

const HOUR = 3_600_000;
let shop: Shop;
let finance: StaffIdentity;
let finance2: StaffIdentity;
let ops: StaffIdentity;

beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  finance = await staffIdentity("FINANCE");
  finance2 = await staffIdentity("FINANCE");
  ops = await staffIdentity("OPERATIONS");
});

/** The Kigali month `at` falls in (UTC+2, no daylight saving), worked out apart from the code under test. */
const monthOf = (at: Date) => new Date(at.getTime() + 2 * HOUR).toISOString().slice(0, 7) as StatementMonth;
const monthAfter = (month: string) => {
  const [year, number] = month.split("-").map(Number) as [number, number];
  return new Date(Date.UTC(year, number, 1)).toISOString().slice(0, 7) as StatementMonth;
};

/** One manual adjustment written at an exact moment: the simplest entry that can be dated freely. */
const adjustment = (sellerId: string, amountRwf: number, createdAt: string | Date, note: string | null = null) =>
  db().vendorLedgerEntry.create({
    data: {
      sellerId, type: "MANUAL_ADJUSTMENT", amountRwf: BigInt(amountRwf), availableAt: new Date(createdAt), createdAt: new Date(createdAt),
      dedupeKey: `adjustment:${randomUUID()}`, note,
    },
  });

/** A delivered synthetic third-party order: 2 x 10,000 by default, so the shop earns 18,000. */
async function deliveredOrder(extra: { subtotalRwf?: bigint; commissionBpsOverride?: number; legDeliveryRwf?: bigint } = {}) {
  const subtotalRwf = extra.subtotalRwf ?? 20_000n;
  const lines = subtotalRwf === 20_000n ? [{ quantity: 2, unitPriceRwf: 10_000n }] : [{ quantity: 1, unitPriceRwf: subtotalRwf }];
  const seeded = await seedThirdPartyOrder({ sellers: [{ ...extra, subtotalRwf, lines }], state: "DELIVERED", paid: true });
  const sellerId = seeded.sellerIds[0]!;
  const vendorOrder = await db().vendorOrder.findUniqueOrThrow({ where: { id: seeded.vendorOrderIds[0]! } });
  return { ...seeded, sellerId, vendorOrder };
}

/** A payout destination changed 72 hours ago and verified 60 hours ago, and the hold over. */
async function payable(sellerId: string) {
  advanceSeconds(169 * 3_600);
  const at = now().getTime();
  await db().seller.update({
    where: { id: sellerId },
    data: {
      payoutMethod: "MTN_MOMO_RWA", payoutDestinationEncrypted: encryptField("0788 123 457"), payoutDestinationMasked: "0788 ••• 457",
      payoutAccountHolderName: "Test Owner", payoutDestinationVersion: 1,
      payoutAccountUpdatedAt: new Date(at - 72 * HOUR), payoutDestinationVerifiedAt: new Date(at - 60 * HOUR),
    },
  });
}

async function failedPayout(sellerId: string): Promise<PayoutView> {
  const draft = await reservePayout(finance, { sellerId }, key(), null);
  const sent = await approvePayout(finance2, draft.id, { expectedVersion: draft.version }, key(), null);
  return resolvePayout(finance, sent.id, { expectedVersion: sent.version, outcome: "FAILED", note: "The number was not reachable" }, key(), null);
}

const totalsOf = (statement: SellerStatement) =>
  statement.salesRwf + statement.feesRwf + statement.returnsRwf + statement.collectionFeesRwf + statement.deliveryRefundsRwf +
  statement.adjustmentsRwf + statement.payoutsRwf;

async function everyStatement(sellerId: string) {
  const months = (await listStatementMonths(sellerId)).map((m) => m.month).reverse();
  return Promise.all(months.map((month) => getStatement(sellerId, month)));
}

async function sessionOf(sellerId: string) {
  const member = await db().sellerMembership.findFirstOrThrow({ where: { sellerId } });
  return `${member.authUserId}:aal2`;
}

/** Runs fn with `write` committed on another connection after the opening balance is read and before the month's entries are. */
async function writingBetweenReads<T>(write: () => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const original = db();
  let openingRead!: () => void;
  const opening = new Promise<void>((resolve) => (openingRead = resolve));
  const watched = original.$extends({
    query: {
      vendorLedgerEntry: {
        async aggregate({ args, query }) {
          const result = await query(args);
          if (args._sum) openingRead();
          return result;
        },
        async findMany({ args, query }) {
          await opening;
          await write();
          return query(args);
        },
      },
    },
  });
  setDbForTests(watched as unknown as Db);
  try {
    return await fn();
  } finally {
    setDbForTests(original);
  }
}

/** Runs fn with `write` committed right after the first time the shop is read. */
async function writingAfterShopRead<T>(write: () => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const original = db();
  let written = false;
  const watched = original.$extends({
    query: {
      seller: {
        async findUnique({ args, query }) {
          const result = await query(args);
          if (!written) {
            written = true;
            await write();
          }
          return result;
        },
      },
    },
  });
  setDbForTests(watched as unknown as Db);
  try {
    return await fn();
  } finally {
    setDbForTests(original);
  }
}

const staffHeader = (staff: StaffIdentity) => `${staff.authUserId}:aal2`;
const sellerCsv = (session: string, month: string) => call(csvRoute.GET, "GET", `/vendor/statements/${month}/csv`, { vendor: session, params: { month } });
const sellerStatement = (session: string, month: string, query = "") =>
  call(statementRoute.GET, "GET", `/vendor/statements/${month}${query}`, { vendor: session, params: { month } });
const staffCsv = (staff: StaffIdentity | null, sellerId: string, month: string) =>
  call(staffCsvRoute.GET, "GET", `/staff/vendors/${sellerId}/statements/${month}/csv`, { ...(staff ? { staff: staffHeader(staff) } : {}), params: { sellerId, month } });

describe("Kigali months", () => {
  it("puts 31 December 23:59:59 and 1 January 00:00:00 Kigali in different months", async () => {
    expect(kigaliMonthRange("2025-12")).toEqual({ from: new Date("2025-11-30T22:00:00.000Z"), to: new Date("2025-12-31T22:00:00.000Z") });
    expect(kigaliMonthRange("2026-01")).toEqual({ from: new Date("2025-12-31T22:00:00.000Z"), to: new Date("2026-01-31T22:00:00.000Z") });

    const { sellerId } = await approvedVendor();
    await adjustment(sellerId, 1_000, "2025-12-31T21:59:59.000Z"); // 31 December 23:59:59 in Kigali
    await adjustment(sellerId, 30, "2025-12-31T21:59:59.999Z");
    await adjustment(sellerId, 2_000, "2025-12-31T22:00:00.000Z"); // 1 January 00:00:00 in Kigali

    const december = await getStatement(sellerId, "2025-12");
    const january = await getStatement(sellerId, "2026-01");
    expect(december).toMatchObject({ month: "2025-12", isOpen: false, openingRwf: 0, adjustmentsRwf: 1_030, closingRwf: 1_030 });
    expect(january).toMatchObject({ month: "2026-01", isOpen: false, openingRwf: 1_030, adjustmentsRwf: 2_000, closingRwf: 3_030 });
    expect(december.lines.map((l) => l.amountRwf)).toEqual([1_000, 30]);
    expect(january.lines.map((l) => l.amountRwf)).toEqual([2_000]);

    // Every month from the first entry to the running one, newest first, only the running one open.
    const months = await listStatementMonths(sellerId);
    expect(months.at(-1)).toEqual({ month: "2025-12", isOpen: false });
    expect(months[0]).toEqual({ month: monthOf(now()), isOpen: true });
    expect(months.filter((m) => m.isOpen)).toHaveLength(1);
    months.slice().reverse().forEach((m, i, all) => {
      if (i > 0) expect(m.month).toBe(monthAfter(all[i - 1]!.month));
    });
  });
});

describe("a month that is not one", () => {
  it("has no range, whoever asks", () => {
    for (const month of ["2026-00", "2026-13", "2026-1", "2026-012", "0050-01", "", "nonsense"]) {
      expect(() => kigaliMonthRange(month as StatementMonth), month).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
    }
  });
});

describe("a statement read while money moves", () => {
  it("never mixes balances from before and after", async () => {
    const { sellerId } = await approvedVendor();
    await adjustment(sellerId, 1_000, "2025-12-10T10:00:00.000Z");
    // 600 leaves in the last second of December in Kigali and comes back in the first of January. The balance was never 1,600.
    const moves = async () => {
      await adjustment(sellerId, -600, "2025-12-31T21:59:59.000Z");
      await adjustment(sellerId, 600, "2025-12-31T22:00:00.000Z");
    };

    const during = await writingBetweenReads(moves, () => getStatement(sellerId, "2026-01"));
    expect(during).toMatchObject({ openingRwf: 1_000, adjustmentsRwf: 0, closingRwf: 1_000, lines: [] });
    // Opened again, it has both.
    expect(await getStatement(sellerId, "2026-01")).toMatchObject({ openingRwf: 400, adjustmentsRwf: 600, closingRwf: 1_000 });
  });

  it("names the file after the shop as the statement shows it, also when the shop is renamed", async () => {
    const { sellerId } = await approvedVendor();
    await adjustment(sellerId, 1_000, "2025-12-10T10:00:00.000Z");
    const before = await db().seller.findUniqueOrThrow({ where: { id: sellerId } });
    const original = db();
    const rename = () => original.seller.update({ where: { id: sellerId }, data: { name: "Renamed shop", slug: `renamed-${sellerId.slice(0, 8)}` } });

    const file = await writingAfterShopRead(rename, () => staffCsv(finance, sellerId, "2025-12"));
    expect(file.status).toBe(200);
    expect(file.bytes.toString("utf8")).toContain(`Shop,${before.name}\r\n`);
    expect(file.headers.get("content-disposition")).toBe(`attachment; filename="beautybox-statement-${before.slug}-2025-12.csv"`);
    expect((await staffCsv(finance, sellerId, "2025-12")).bytes.toString("utf8")).toContain("Shop,Renamed shop\r\n");
  });
});

describe("statement totals", () => {
  it("opens with the last closing balance and adds up exactly", async () => {
    const order = await deliveredOrder();
    const { sellerId } = order;
    await adjustment(sellerId, 5_000, "2025-10-15T10:00:00.000Z", "Opening credit");
    await adjustment(sellerId, -700, "2025-12-02T10:00:00.000Z");
    const line = await db().orderLine.findFirstOrThrow({ where: { orderId: order.orderId } });
    await acceptReturn(ops, {
      orderId: order.orderId, lines: [{ orderLineId: line.id, quantity: 1 }], reason: "FAULTY", sealed: false, disposition: "WRITE_OFF",
      collectionFeeRwf: 500, note: "Pump broken on arrival",
    }, key(), null);
    await payable(sellerId);
    await failedPayout(sellerId);
    await reservePayout(finance, { sellerId, amountRwf: 6_000 }, key(), null); // stays reserved

    const statements = await everyStatement(sellerId);
    statements.forEach((statement, i) => {
      expect(statement.openingRwf, statement.month).toBe(i === 0 ? 0 : statements[i - 1]!.closingRwf);
      expect(statement.openingRwf + totalsOf(statement), statement.month).toBe(statement.closingRwf);
      expect(statement.openingRwf + statement.lines.reduce((sum, l) => sum + l.amountRwf, 0), statement.month).toBe(statement.closingRwf);
    });

    const across = (pick: (s: SellerStatement) => number) => statements.reduce((sum, s) => sum + pick(s), 0);
    const delivery = (await db().returnRecord.findFirstOrThrow({ where: { orderId: order.orderId } })).deliveryRefundRwf;
    expect(across((s) => s.salesRwf)).toBe(20_000);
    expect(across((s) => s.feesRwf)).toBe(-2_000);
    expect(across((s) => s.returnsRwf)).toBe(-9_000);
    expect(across((s) => s.collectionFeesRwf)).toBe(-500);
    expect(delivery).toBeGreaterThan(0n);
    expect(across((s) => s.deliveryRefundsRwf)).toBe(-Number(delivery));
    expect(across((s) => s.adjustmentsRwf)).toBe(4_300);
    expect(across((s) => s.payoutsRwf)).toBe(-6_000);

    // Ruling P3: the running month closes on the balance today; a closed month on the entries before its end.
    const balances = await transaction((tx) => sellerBalances(tx, sellerId));
    expect(statements.at(-1)).toMatchObject({ isOpen: true, closingRwf: Number(balances.totalRwf) });
    const byMonth = new Map(statements.map((s) => [s.month, s]));
    expect(byMonth.get("2025-10")).toMatchObject({ isOpen: false, closingRwf: 5_000 });
    // A quiet month is still a statement: nothing moved.
    expect(byMonth.get("2025-11")).toMatchObject({ openingRwf: 5_000, closingRwf: 5_000, adjustmentsRwf: 0, lines: [] });
    expect(byMonth.get("2025-12")).toMatchObject({ openingRwf: 5_000, closingRwf: 4_300 });
    expect(Number(balances.totalRwf)).not.toBe(4_300);
  });

  it("shows a sale as gross and fee, and the two add up to the ledger earning", async () => {
    const { sellerId, vendorOrder } = await deliveredOrder({ subtotalRwf: 9_999n, commissionBpsOverride: 1_250 });
    const earning = await db().vendorLedgerEntry.findFirstOrThrow({ where: { sellerId, type: "EARNING" } });
    expect(earning.amountRwf).toBe(8_749n);

    const statement = await getStatement(sellerId, monthOf(earning.createdAt));
    expect(statement).toMatchObject({ salesRwf: 9_999, feesRwf: -1_250, closingRwf: 8_749 });
    expect(statement.lines).toEqual([
      { at: earning.createdAt.toISOString(), type: "SALE", orderReference: vendorOrder.reference, note: null, amountRwf: 9_999 },
      { at: earning.createdAt.toISOString(), type: "FEE", orderReference: vendorOrder.reference, note: null, amountRwf: -1_250 },
    ]);
  });

  it("shows a sale without a fee as one line", async () => {
    const { sellerId, vendorOrder } = await deliveredOrder({ commissionBpsOverride: 0 });
    const earning = await db().vendorLedgerEntry.findFirstOrThrow({ where: { sellerId, type: "EARNING" } });

    const statement = await getStatement(sellerId, monthOf(earning.createdAt));
    expect(Object.is(statement.feesRwf, 0)).toBe(true);
    expect(statement).toMatchObject({ salesRwf: 20_000, closingRwf: 20_000 });
    expect(statement.lines).toEqual([
      { at: earning.createdAt.toISOString(), type: "SALE", orderReference: vendorOrder.reference, note: null, amountRwf: 20_000 },
    ]);
  });

  it("shows a failed payout and its reversal as two lines", async () => {
    const { sellerId } = await deliveredOrder();
    await payable(sellerId);
    const payout = await failedPayout(sellerId);
    expect(payout.state).toBe("FAILED");

    const statement = await getStatement(sellerId, monthOf(now()));
    const moves = statement.lines.filter((l) => l.type === "PAYOUT_DEBIT" || l.type === "PAYOUT_REVERSAL");
    expect(moves.map((l) => [l.type, l.amountRwf])).toEqual([["PAYOUT_DEBIT", -18_000], ["PAYOUT_REVERSAL", 18_000]]);
    expect(statement.payoutsRwf).toBe(0);
  });

  it("reads the ledger through its seller index", async () => {
    // 20,000 synthetic entries over 20 shops, so reading one shop is 5% of the table.
    const sellers = await Promise.all(Array.from({ length: 20 }, () => approvedVendor()));
    await ownerQuery(
      `INSERT INTO commerce.vendor_ledger_entries (seller_id, type, amount_rwf, available_at, dedupe_key, created_at)
       SELECT s.id, 'MANUAL_ADJUSTMENT', 100, t.at, 'adjustment:' || gen_random_uuid(), t.at
         FROM unnest($1::uuid[]) AS s(id)
        CROSS JOIN (SELECT timestamptz '2025-06-01' + n * interval '8 hours' AS at FROM generate_series(1, 1000) AS n) AS t`,
      [sellers.map((s) => s.sellerId)],
    );
    await ownerQuery("ANALYZE commerce.vendor_ledger_entries");

    let statement: SellerStatement | undefined;
    const { queries, error } = await captureSql(async () => {
      statement = await getStatement(sellers[0]!.sellerId, "2025-12");
    });
    expect(error).toBeUndefined();
    expect(statement!.lines.length).toBeGreaterThan(80);
    const reads = queries.filter((c) => /vendor_ledger_entries/.test(c.query));
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      const plan = await explainPlan(read);
      expect(planReadsIndex(plan, "vendor_ledger_entries_seller_id_available_at_id_idx"), `${read.query}\n${plan.text}`).toBe(true);
      console.log(`[statement plan] ${plan.executionMs.toFixed(2)} ms, ${plan.sharedHit} shared hits, ${plan.sharedRead} reads: ${plan.text}`);
    }
  });
});

describe("who may read a statement", () => {
  it("answers 404 for a future month, a month before the first entry, and another shop", async () => {
    const mine = await approvedVendor();
    const other = await approvedVendor();
    const quiet = await approvedVendor();
    await adjustment(mine.sellerId, 1_000, "2025-10-15T10:00:00.000Z");
    await adjustment(other.sellerId, 9_000, "2025-12-15T10:00:00.000Z");
    const current = monthOf(now());

    for (const month of [monthAfter(current), "2025-09", "2025-13", "2025-00", "2026-00", "2025-1", "nonsense"]) {
      await expectDomainError(getStatement(mine.sellerId, month as StatementMonth), "NOT_FOUND");
      expect((await sellerStatement(mine.session, month)).status, month).toBe(404);
      expect((await sellerCsv(mine.session, month)).status, month).toBe(404);
      expect((await staffCsv(finance, mine.sellerId, month)).status, month).toBe(404);
    }

    // Another shop's history does not give this shop a month, and no URL names another shop.
    expect((await sellerStatement(other.session, "2025-10")).status).toBe(404);
    expect((await sellerStatement(other.session, "2025-12")).body).toMatchObject({ openingRwf: 0, closingRwf: 9_000 });
    expect((await sellerStatement(mine.session, "2025-12")).body).toMatchObject({ openingRwf: 1_000, closingRwf: 1_000 });
    expect((await sellerStatement(mine.session, "2025-12", `?expectedSellerId=${other.sellerId}`)).status).toBe(409);
    expect((await sellerStatement(mine.session, "2025-12", `?sellerId=${other.sellerId}`)).status).toBe(422);

    // A shop with no entries has no months, and BeautyBOX's own shop has no ledger at all.
    expect((await call(monthsRoute.GET, "GET", "/vendor/statements", { vendor: quiet.session })).body).toEqual({ items: [] });
    expect((await sellerStatement(quiet.session, current)).status).toBe(404);
    for (const sellerId of [quiet.sellerId, shop.seller.id, randomUUID(), "not-a-shop"]) {
      expect((await staffCsv(finance, sellerId, current)).status, sellerId).toBe(404);
    }
    expect((await call(monthsRoute.GET, "GET", "/vendor/statements", {})).status).toBe(401);
    expect((await sellerStatement("", current)).status).toBe(401);
  });

  it("gives Finance a suspended shop's statement, and the shop no screen or file", async () => {
    const { sellerId, session } = await approvedVendor();
    await adjustment(sellerId, 1_000, "2025-12-10T10:00:00.000Z");
    await db().seller.update({ where: { id: sellerId }, data: { status: "SUSPENDED", isPaused: true } });

    const file = await staffCsv(finance, sellerId, "2025-12");
    expect(file.status).toBe(200);
    expect(file.bytes.toString("utf8")).toContain("Closing balance,1000\r\n");
    for (const refused of [
      await call(monthsRoute.GET, "GET", "/vendor/statements", { vendor: session }), await sellerStatement(session, "2025-12"), await sellerCsv(session, "2025-12"),
    ]) {
      expect(refused.status).toBe(403);
      expect(refused.bytes.toString("utf8")).not.toContain("1000");
    }
  });

  it("never contains the shopper's name, phone, address, order id or order total", async () => {
    const order = await deliveredOrder({ legDeliveryRwf: 1_700n });
    const { sellerId } = order;
    await payable(sellerId);
    await failedPayout(sellerId);
    const record = await db().order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(record.totalRwf).toBe(21_700n);
    const session = await sessionOf(sellerId);
    const month = (await listStatementMonths(sellerId)).at(-1)!.month;

    const months = await call(monthsRoute.GET, "GET", "/vendor/statements", { vendor: session });
    const answers = [JSON.stringify(months.body)];
    for (const { month: each } of await listStatementMonths(sellerId)) {
      answers.push(JSON.stringify((await sellerStatement(session, each)).body), (await sellerCsv(session, each)).bytes.toString("utf8"));
    }
    answers.push((await staffCsv(finance, sellerId, month)).bytes.toString("utf8"));
    const text = answers.join("\n");
    expect(text).toContain(order.vendorOrder.reference);
    for (const secret of [
      "Synthetic Recipient", "+250788555111", "0788555111", "buyer@example.com", "Blue gate", "30.09", order.orderId, order.receiptId!,
      "21700", "21,700", "0788 123 457", finance.staffId, finance.displayName, "destinationSnapshot", "payoutDestinationEncrypted",
    ]) {
      expect(text, secret).not.toContain(secret);
    }
    expect(text).not.toMatch(/v1\.[A-Za-z0-9_-]{16}\./);
  });

  it("downloads as a named CSV that says what it is, for the seller and for staff with payouts.read", async () => {
    const { sellerId, vendorOrder } = await deliveredOrder();
    await adjustment(sellerId, -250, now(), "=cmd, \"quoted\"");
    const slug = (await db().seller.findUniqueOrThrow({ where: { id: sellerId } })).slug!;
    const month = monthOf(now());
    const session = await sessionOf(sellerId);

    const mine = await sellerCsv(session, month);
    expect(mine.status).toBe(200);
    expect(mine.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(mine.headers.get("content-disposition")).toBe(`attachment; filename="beautybox-statement-${slug}-${month}.csv"`);
    expect(mine.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    const text = mine.bytes.toString("utf8");
    expect(text.startsWith("\uFEFF")).toBe(true);
    expect(text).toContain("This is a record of your BeautyBOX sales and payouts. It is not a tax invoice.\r\n");
    expect(text).toContain("So far this month");
    expect(text).toContain("Opening balance,0\r\n");
    expect(text).toContain("Closing balance,17750\r\n");
    // A clawback is net of the fee BeautyBOX gives back, and the total says so.
    expect(text).toContain("Returns (after BeautyBOX fee),0\r\n");
    // A screen opened for another shop never downloads this one's file.
    const elsewhere = await call(csvRoute.GET, "GET", `/vendor/statements/${month}/csv?expectedSellerId=${randomUUID()}`, { vendor: session, params: { month } });
    expect(elsewhere.status).toBe(409);
    expect(text).toContain(`${vendorOrder.reference},,20000\r\n`);
    expect(text).toContain(`"'=cmd, ""quoted""",-250\r\n`);

    for (const staff of [finance, await staffIdentity("ADMIN")]) {
      const allowed = await staffCsv(staff, sellerId, month);
      expect(allowed.status, staff.role).toBe(200);
      expect(allowed.bytes.toString("utf8")).toBe(text);
      expect(allowed.headers.get("content-disposition")).toBe(mine.headers.get("content-disposition"));
      expect(allowed.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    }
    for (const staff of [ops, await staffIdentity("SUPPORT")]) {
      const refused = await staffCsv(staff, sellerId, month);
      expect(refused.status, staff.role).toBe(403);
      expect(refused.bytes.toString("utf8")).not.toContain("Opening balance");
    }
    expect((await staffCsv(null, sellerId, month)).status).toBe(401);
    // A seller session is not a staff session.
    expect((await call(staffCsvRoute.GET, "GET", `/staff/vendors/${sellerId}/statements/${month}/csv`, { vendor: session, params: { sellerId, month } })).status).toBe(401);
  });
});
