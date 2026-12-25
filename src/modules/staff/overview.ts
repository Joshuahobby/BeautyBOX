import "server-only";
import { Prisma } from "@/generated/prisma/client";
import { db } from "@/server/db";
import { PRIMARY_FULFILLMENT_SEQUENCE } from "@/modules/fulfillment/primary";
import { sellableLotCondition, staffSellableVariantWhere } from "@/modules/inventory/eligibility";
import { countUnpaidDirectRefunds } from "@/modules/refunds/direct";
import { showsReturns } from "@/modules/returns/requests";
import { currentSettings, kigaliToday } from "@/modules/settings/settings";
import { now } from "@/modules/shared/clock";
import { toRwf } from "@/modules/shared/money";
import {
  LOW_STOCK_UNITS,
  WAITING_FLAG_MINUTES,
  bucketIndex,
  kigaliDayStart,
  minutesBetween,
  periodRange,
  type Period,
  variantName,
  variantShade,
} from "./overview-math";

// Staff overview projections. Every figure comes from recorded orders, stock lots, offers
// and queues; nothing is estimated. Sales count orders by the time payment was confirmed,
// leave out unpaid and cancelled orders, and are before refunds. Demo orders are counted
// and reported separately so staging is not blank; the page says how many there are.
// No projection here carries recipient names, phones or addresses.

type Totals = { revenueRwf: number; orders: number; units: number };
const emptyTotals = (): Totals => ({ revenueRwf: 0, orders: 0, units: 0 });

export type ProductSales = { productId: string; title: string; brand: string; category: string; units: number; revenueRwf: number };
export type BrandSales = { brand: string; units: number; revenueRwf: number; previousUnits: number; previousRevenueRwf: number };

export async function salesOverview(period: Period, at: Date) {
  const range = periodRange(period, at);
  const orders = await db().order.findMany({
    where: { paidAt: { gte: range.prevFrom, lt: range.to }, state: { notIn: ["AWAITING_PAYMENT", "CANCELLED"] } },
    select: {
      paidAt: true,
      totalRwf: true,
      snapshotRevision: true,
      dataOrigin: true,
      lines: {
        select: {
          snapshotRevision: true,
          quantity: true,
          lineTotalRwf: true,
          variant: { select: { product: { select: { id: true, title: true, brand: true, category: { select: { title: true, parent: { select: { title: true } } } } } } } },
        },
      },
    },
  });

  const current = emptyTotals();
  const previous = emptyTotals();
  const series = { revenueRwf: Array<number>(range.buckets).fill(0), orders: Array<number>(range.buckets).fill(0), units: Array<number>(range.buckets).fill(0) };
  const products = new Map<string, ProductSales>();
  const categories = new Map<string, number>();
  const brands = new Map<string, BrandSales>();
  let demoOrders = 0;

  for (const order of orders) {
    const paidAt = order.paidAt!;
    const isCurrent = paidAt >= range.from;
    const isPrevious = paidAt >= range.prevFrom && paidAt < range.prevTo;
    if (!isCurrent && !isPrevious) continue;
    const total = toRwf(order.totalRwf);
    const lines = order.lines.filter((l) => l.snapshotRevision === order.snapshotRevision);
    const units = lines.reduce((n, l) => n + l.quantity, 0);
    const bucket = isCurrent ? current : previous;
    bucket.revenueRwf += total;
    bucket.orders += 1;
    bucket.units += units;
    if (isCurrent) {
      if (order.dataOrigin !== "VERIFIED") demoOrders += 1;
      const i = bucketIndex(range, paidAt);
      series.revenueRwf[i]! += total;
      series.orders[i]! += 1;
      series.units[i]! += units;
    }
    for (const line of lines) {
      const product = line.variant.product;
      const lineRwf = toRwf(line.lineTotalRwf);
      const brand = brands.get(product.brand) ?? { brand: product.brand, units: 0, revenueRwf: 0, previousUnits: 0, previousRevenueRwf: 0 };
      if (isCurrent) {
        brand.units += line.quantity;
        brand.revenueRwf += lineRwf;
        const category = product.category.parent?.title ?? product.category.title;
        categories.set(category, (categories.get(category) ?? 0) + line.quantity);
        const p = products.get(product.id) ?? { productId: product.id, title: product.title, brand: product.brand, category, units: 0, revenueRwf: 0 };
        p.units += line.quantity;
        p.revenueRwf += lineRwf;
        products.set(product.id, p);
      } else {
        brand.previousUnits += line.quantity;
        brand.previousRevenueRwf += lineRwf;
      }
      brands.set(product.brand, brand);
    }
  }

  return {
    range,
    current,
    previous,
    series,
    demoOrders,
    products: [...products.values()].sort((a, b) => b.units - a.units || b.revenueRwf - a.revenueRwf || a.title.localeCompare(b.title)),
    categories: [...categories.entries()].map(([name, units]) => ({ name, units })).sort((a, b) => b.units - a.units || a.name.localeCompare(b.name)),
    brands: [...brands.values()].filter((b) => b.units > 0).sort((a, b) => b.units - a.units || b.revenueRwf - a.revenueRwf || a.brand.localeCompare(b.brand)),
  };
}

export type CounterTicket = {
  id: string;
  reference: string;
  version: number;
  totalRwf: number;
  itemCount: number;
  items: string;
  isDemo: boolean;
  /** Minutes since payment was confirmed. */
  waitingMinutes: number;
  flagged: boolean;
  collectedAt: Date | null;
  deliveredAt: Date | null;
};

const TICKET_SELECT = {
  id: true,
  reference: true,
  version: true,
  totalRwf: true,
  paidAt: true,
  createdAt: true,
  snapshotRevision: true,
  dataOrigin: true,
  state: true,
  lines: { select: { snapshotRevision: true, title: true, attributes: true, quantity: true } },
  fulfillments: { where: { sequence: PRIMARY_FULFILLMENT_SEQUENCE }, take: 1, select: { collectedAt: true, deliveredAt: true } },
} as const;

/** Orders in progress by state, plus today's deliveries (Kigali day). Oldest work first. */
export async function counterLanes(at: Date, perLane = 3) {
  const dayStart = kigaliDayStart(at);
  const primaryToday = { sequence: PRIMARY_FULFILLMENT_SEQUENCE, deliveredAt: { gte: dayStart } };
  const deliveredToday = { state: "DELIVERED" as const, fulfillments: { some: primaryToday } };
  const take = Math.min(Math.max(perLane, 1), 10);
  const [
    paidCount,
    preparingCount,
    dispatchedCount,
    deliveredCount,
    paidDemoCount,
    preparingDemoCount,
    dispatchedDemoCount,
    deliveredDemoCount,
    paid,
    preparing,
    dispatched,
    delivered,
  ] = await Promise.all([
    db().order.count({ where: { state: "PAID" } }),
    db().order.count({ where: { state: "PREPARING" } }),
    db().order.count({ where: { state: "DISPATCHED" } }),
    db().order.count({ where: deliveredToday }),
    db().order.count({ where: { state: "PAID", dataOrigin: { not: "VERIFIED" } } }),
    db().order.count({ where: { state: "PREPARING", dataOrigin: { not: "VERIFIED" } } }),
    db().order.count({ where: { state: "DISPATCHED", dataOrigin: { not: "VERIFIED" } } }),
    db().order.count({ where: { ...deliveredToday, dataOrigin: { not: "VERIFIED" } } }),
    db().order.findMany({ where: { state: "PAID" }, orderBy: [{ paidAt: "asc" }, { id: "asc" }], take, select: TICKET_SELECT }),
    db().order.findMany({ where: { state: "PREPARING" }, orderBy: [{ paidAt: "asc" }, { id: "asc" }], take, select: TICKET_SELECT }),
    db().order.findMany({ where: { state: "DISPATCHED" }, orderBy: [{ paidAt: "asc" }, { id: "asc" }], take, select: TICKET_SELECT }),
    // An order cannot be sorted by a field of its fulfillment list, so read the primary trips instead: one per order.
    db()
      .fulfillment.findMany({
        where: { ...primaryToday, order: { state: "DELIVERED" } },
        orderBy: [{ deliveredAt: "desc" }, { orderId: "asc" }],
        take,
        select: { order: { select: TICKET_SELECT } },
      })
      .then((rows) => rows.map((r) => r.order)),
  ]);
  const ticket = (o: (typeof paid)[number]): CounterTicket => {
    const lines = o.lines.filter((l) => l.snapshotRevision === o.snapshotRevision);
    const names = lines.map((l) => `${variantName(l.title, l.attributes)}${l.quantity > 1 ? ` ×${l.quantity}` : ""}`);
    const waitingMinutes = minutesBetween(o.paidAt ?? o.createdAt, at);
    return {
      id: o.id,
      reference: o.reference,
      version: o.version,
      totalRwf: toRwf(o.totalRwf),
      itemCount: lines.reduce((n, l) => n + l.quantity, 0),
      items: names.length > 2 ? `${names.slice(0, 2).join(" · ")} · +${names.length - 2} more` : names.join(" · "),
      isDemo: o.dataOrigin !== "VERIFIED",
      waitingMinutes,
      flagged: o.state === "PAID" && waitingMinutes >= WAITING_FLAG_MINUTES,
      collectedAt: o.fulfillments[0]?.collectedAt ?? null,
      deliveredAt: o.fulfillments[0]?.deliveredAt ?? null,
    };
  };
  return [
    { key: "PAID" as const, count: paidCount, demoCount: paidDemoCount, tickets: paid.map(ticket) },
    { key: "PREPARING" as const, count: preparingCount, demoCount: preparingDemoCount, tickets: preparing.map(ticket) },
    { key: "DISPATCHED" as const, count: dispatchedCount, demoCount: dispatchedDemoCount, tickets: dispatched.map(ticket) },
    { key: "DELIVERED" as const, count: deliveredCount, demoCount: deliveredDemoCount, tickets: delivered.map(ticket) },
  ];
}

export type ShelfItem = { variantId: string; sku: string; name: string; product: string; shade: string; available: number; low: boolean };

/**
 * Available stock (on hand less reserved and committed) for every active variant of a
 * published product that passes the storefront's shop and moderation checks, lowest first, so
 * the shelf always shows what runs out soonest. Third-party goods are left out while the
 * marketplace is off.
 */
export async function shelfLevels(options: { limit?: number; lowOnly?: boolean } = {}) {
  const settings = await currentSettings();
  const variants = await db().variant.findMany({
    where: staffSellableVariantWhere(settings),
    select: {
      id: true,
      sku: true,
      attributes: true,
      product: { select: { title: true } },
    },
  });
  const availability = new Map<string, number>();
  if (variants.length > 0) {
    const scope = { locationId: settings.activeLocationId, todayKigali: kigaliToday(now()) };
    const rows = await db().$queryRaw<{ variant_id: string; available: bigint }[]>`
      SELECT l.variant_id, SUM(l.quantity_on_hand - l.reserved_qty - l.committed_qty) AS available
        FROM commerce.inventory_lots l
       WHERE l.variant_id IN (${Prisma.join(variants.map((v) => Prisma.sql`${v.id}::uuid`))})
         AND ${sellableLotCondition("l", scope)}
       GROUP BY l.variant_id`;
    for (const row of rows) availability.set(row.variant_id, Math.max(0, Number(row.available)));
  }
  const all: ShelfItem[] = variants
    .map((v) => {
      const available = availability.get(v.id) ?? 0;
      return { variantId: v.id, sku: v.sku, name: variantName(v.product.title, v.attributes), product: v.product.title, shade: variantShade(v.attributes), available, low: available <= LOW_STOCK_UNITS };
    })
    .sort((a, b) => a.available - b.available || a.name.localeCompare(b.name));
  const shown = options.lowOnly ? all.filter((i) => i.low) : all;
  return { items: shown.slice(0, options.limit ?? 12), total: all.length, lowCount: all.filter((i) => i.low).length, shownTotal: shown.length };
}

/** The staff new-order picker: the same variants as the shelf levels, by product code. */
export async function staffOrderVariants() {
  return db().variant.findMany({
    where: staffSellableVariantWhere(await currentSettings()),
    include: { product: { select: { title: true } } },
    orderBy: { sku: "asc" },
  });
}

export type PromotionItem = { kind: "Offer" | "Bundle"; name: string; detail: string; maxPercentOff: number; live: boolean; startsAt: Date; endsAt: Date | null };

/**
 * Offers and bundles that are live now or start within the next 7 days, together with
 * the un-sliced total so the overview can disclose truncation and prioritize expiring promos.
 */
export async function promotionOverview(at: Date, limit = 5): Promise<{ items: PromotionItem[]; total: number }> {
  const horizon = new Date(at.getTime() + 7 * 24 * 3_600_000);
  const [offers, bundles] = await Promise.all([
    db().offer.findMany({
      where: { endedAt: null, endsAt: { gt: at }, startsAt: { lt: horizon } },
      select: { campaign: true, percentOff: true, startsAt: true, endsAt: true },
      orderBy: [{ startsAt: "asc" }, { campaign: "asc" }],
    }),
    db().bundle.findMany({
      where: { endedAt: null, startsAt: { lt: horizon }, OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
      select: { name: true, percentOff: true, startsAt: true, endsAt: true, _count: { select: { items: true } } },
      orderBy: [{ startsAt: "asc" }, { name: "asc" }],
    }),
  ]);
  // One offer row per product: group a campaign's rows that share a schedule.
  const campaigns = new Map<string, { name: string; startsAt: Date; endsAt: Date; products: number; min: number; max: number }>();
  for (const o of offers) {
    const id = `${o.campaign}|${o.startsAt.toISOString()}|${o.endsAt.toISOString()}`;
    const c = campaigns.get(id) ?? { name: o.campaign, startsAt: o.startsAt, endsAt: o.endsAt, products: 0, min: o.percentOff, max: o.percentOff };
    c.products += 1;
    c.min = Math.min(c.min, o.percentOff);
    c.max = Math.max(c.max, o.percentOff);
    campaigns.set(id, c);
  }
  const percent = (min: number, max: number) => (min === max ? `${min}% off` : `${min}–${max}% off`);
  const items: PromotionItem[] = [
    ...[...campaigns.values()].map((c) => ({
      kind: "Offer" as const,
      name: c.name,
      detail: `${percent(c.min, c.max)} · ${c.products} ${c.products === 1 ? "product" : "products"}`,
      maxPercentOff: c.max,
      live: c.startsAt <= at,
      startsAt: c.startsAt,
      endsAt: c.endsAt,
    })),
    ...bundles.map((b) => ({
      kind: "Bundle" as const,
      name: b.name,
      detail: `${b.percentOff}% off together · ${b._count.items} ${b._count.items === 1 ? "product" : "products"}`,
      maxPercentOff: b.percentOff,
      live: b.startsAt <= at,
      startsAt: b.startsAt,
      endsAt: b.endsAt,
    })),
  ];
  const sorted = items.sort((a, b) => {
    if (a.live !== b.live) return Number(b.live) - Number(a.live);
    // Soonest-ending or scheduled-end promos surface ahead of open-ended bundles.
    if (a.endsAt && b.endsAt) return a.endsAt.getTime() - b.endsAt.getTime() || a.startsAt.getTime() - b.startsAt.getTime() || a.name.localeCompare(b.name);
    if (a.endsAt || b.endsAt) return a.endsAt ? -1 : 1;
    return a.startsAt.getTime() - b.startsAt.getTime() || a.name.localeCompare(b.name);
  });
  return { items: sorted.slice(0, limit), total: sorted.length };
}

/** Offers and bundles that are live now or start within the next 7 days. */
export async function promotions(at: Date, limit = 5): Promise<PromotionItem[]> {
  return (await promotionOverview(at, limit)).items;
}

/** Queues that need a decision, including overdue paid orders. Payment queues are counted only for finance roles. */
export async function attentionCounts(finance: boolean, at: Date = now()) {
  const [paidOrders, cancelRequests, onHold, smsProblems, returnRequests, unresolved, flagged, openCases, directRefunds] = await Promise.all([
    db().order.findMany({ where: { state: "PAID" }, select: { paidAt: true, createdAt: true, dataOrigin: true } }),
    db().operation.count({ where: { type: "CANCELLATION_REQUEST", state: "PENDING" } }),
    db().order.count({ where: { state: "ON_HOLD" } }),
    db().notification.count({ where: { state: { in: ["FAILED", "UNKNOWN"] } } }),
    // While return requests are off and nobody ever asked, the menu has already looked: nothing is counted.
    showsReturns().then((shown) => (shown ? db().returnRequest.count({ where: { state: "REQUESTED" } }) : 0)),
    finance ? db().paymentAttempt.count({ where: { state: { in: ["CREATED", "PENDING"] } } }) : 0,
    finance ? db().paymentAttempt.count({ where: { verificationFlag: { not: null } } }) : 0,
    finance ? db().refundCase.count({ where: { state: "OPEN" } }) : 0,
    finance ? countUnpaidDirectRefunds() : 0,
  ]);
  const overdue = paidOrders.filter((o) => minutesBetween(o.paidAt ?? o.createdAt, at) >= WAITING_FLAG_MINUTES);
  const paidOverdue = overdue.length;
  const paidOverdueDemo = overdue.filter((o) => o.dataOrigin !== "VERIFIED").length;
  return { paidOverdue, paidOverdueDemo, cancelRequests, onHold, smsProblems, returnRequests, unresolved, flagged, openCases, directRefunds };
}
