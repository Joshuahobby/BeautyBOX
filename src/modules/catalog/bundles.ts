import "server-only";
import { randomUUID } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { z } from "@/lib/validation";
import { db, transaction, type Db, type Tx } from "@/server/db";
import { currentSettings } from "@/modules/settings/settings";
import { isProductEligible, isPublicProduct, productVisibilitySelect, type MarketplaceVisibilitySettings } from "@/modules/inventory/eligibility";
import { now } from "@/modules/shared/clock";
import { DomainError, notFound } from "@/modules/shared/errors";
import {
  claimIdempotencyKey,
  completeIdempotencyKey,
  requestHash,
} from "@/modules/idempotency/idempotency";
import { audit } from "@/modules/audit/audit";
import type { StaffIdentity } from "@/modules/staff/identity";
import type { BundleRule } from "@/lib/bundle-price";
import { offerUnitPrice } from "@/lib/offer-price";

// Bundles (DR-075): a set of 2–6 products sold together for less while live. evaluateBasket
// applies them through src/lib/bundle-price.ts, so the cart, checkout, quote, payment and order
// line all agree; each unit pays the better of its offer price and its bundle price.

export type LiveBundle = BundleRule & {
  startsAt: Date;
  endsAt: Date | null;
  isDemo: boolean;
};

const liveWhere = (at: Date): Prisma.BundleWhereInput => ({
  startsAt: { lte: at },
  AND: [
    { OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
    { OR: [{ endedAt: null }, { endedAt: { gt: at } }] },
  ],
});

/** Live bundles that include any of the given products (all live bundles when none are given). */
export async function liveBundles(
  client: Db | Tx,
  productIds: string[] | null,
  at: Date = now(),
  settings?: MarketplaceVisibilitySettings,
): Promise<LiveBundle[]> {
  if (productIds && productIds.length === 0) return [];
  const visibility = settings ?? await currentSettings(client);
  const rows = await client.bundle.findMany({
    where: {
      ...liveWhere(at),
      ...(productIds
        ? { items: { some: { productId: { in: [...new Set(productIds)] } } } }
        : {}),
    },
    include: {
      items: {
        orderBy: { position: "asc" },
        include: { product: { select: productVisibilitySelect } },
      },
    },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
  });
  const eligible = rows.filter((b) => b.items.every((i) => isPublicProduct(i.product, visibility)));
  return eligible.map((b) => ({
    id: b.id,
    name: b.name,
    percentOff: b.percentOff,
    productIds: b.items.map((i) => i.productId),
    startsAt: b.startsAt,
    endsAt: b.endsAt,
    isDemo: b.dataOrigin !== "VERIFIED",
  }));
}

// ---- Staff management -------------------------------------------------------------------

export type StaffBundleView = {
  id: string;
  name: string;
  percentOff: number;
  products: { id: string; title: string; brand: string }[];
  startsAt: string;
  endsAt: string | null;
  endedAt: string | null;
  status: "SCHEDULED" | "LIVE" | "ENDED";
  isDemo: boolean;
  version: number;
  /** CC-52: the shop of a seller's own bundle (staff may end it, not edit it); null for a BeautyBOX bundle. */
  shopName: string | null;
};

export const bundleInput = z.strictObject({
  name: z.string().trim().min(1).max(80),
  percentOff: z.number().int().min(1).max(90),
  productIds: z.array(z.uuid()).min(2).max(6),
  startsAt: z.iso.datetime({ offset: true }),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
});
export type BundleInput = z.infer<typeof bundleInput>;

export const updateBundleInput = bundleInput.omit({ productIds: true }).extend({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  reason: z.string().trim().min(1).max(500),
});
export type UpdateBundleInput = z.infer<typeof updateBundleInput>;

export const endBundleInput = z.strictObject({
  expectedVersion: z.number().int().min(1).max(2_147_483_647),
  reason: z.string().trim().min(1).max(500),
});

function statusOf(
  b: { startsAt: Date; endsAt: Date | null; endedAt: Date | null },
  at: Date,
): StaffBundleView["status"] {
  if (b.endedAt && b.endedAt <= at) return "ENDED";
  if (b.endsAt && b.endsAt <= at) return "ENDED";
  if (b.startsAt > at) return "SCHEDULED";
  return "LIVE";
}

export async function listStaffBundles(
  opts: { include?: "current" | "all"; id?: string } = {},
): Promise<StaffBundleView[]> {
  const at = now();
  const rows = await db().bundle.findMany({
    where: opts.id
      ? { id: opts.id }
      : opts.include === "all"
        ? {}
        : {
            AND: [
              { OR: [{ endsAt: null }, { endsAt: { gt: at } }] },
              { OR: [{ endedAt: null }, { endedAt: { gt: at } }] },
            ],
          },
    include: {
      seller: { select: { type: true, name: true } },
      items: {
        orderBy: { position: "asc" },
        include: {
          product: { select: { id: true, title: true, brand: true } },
        },
      },
    },
    orderBy: [{ startsAt: "asc" }, { createdAt: "asc" }],
  });
  return rows.map((b) => ({
    id: b.id,
    name: b.name,
    percentOff: b.percentOff,
    products: b.items.map((i) => i.product),
    startsAt: b.startsAt.toISOString(),
    endsAt: b.endsAt?.toISOString() ?? null,
    endedAt: b.endedAt?.toISOString() ?? null,
    status: statusOf(b, at),
    isDemo: b.dataOrigin !== "VERIFIED",
    version: b.version,
    shopName: b.seller.type === "THIRD_PARTY" ? b.seller.name : null,
  }));
}

async function getStaffBundle(id: string): Promise<StaffBundleView> {
  const [bundle] = await listStaffBundles({ id });
  if (!bundle) throw notFound();
  return bundle;
}

function validateWindow(input: Pick<BundleInput, "startsAt" | "endsAt">) {
  if (input.endsAt && new Date(input.endsAt) <= new Date(input.startsAt)) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "The bundle must end after it starts.",
      {
        fieldErrors: [
          { field: "endsAt", message: "Choose an end after the start." },
        ],
      },
    );
  }
  if (input.endsAt && new Date(input.endsAt) <= now()) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "The bundle would already be over.",
      {
        fieldErrors: [
          { field: "endsAt", message: "Choose an end in the future." },
        ],
      },
    );
  }
}

async function lockBundleProducts(tx: Tx, ids: string[]) {
  if (new Set(ids).size !== ids.length) {
    throw new DomainError(
      "VALIDATION_ERROR",
      "Each product can be in a bundle once.",
      {
        fieldErrors: [
          { field: "productIds", message: "Choose different products." },
        ],
      },
    );
  }
  const sorted = [...ids].sort();
  const products = await tx.$queryRaw<
    { id: string; title: string; publish_state: string; data_origin: string; seller_id: string; official: boolean }[]
  >`
    SELECT id, title, publish_state, data_origin, seller_id,
           seller_id IN (SELECT id FROM commerce.sellers WHERE type = 'FIRST_PARTY') AS official
      FROM commerce.products
     WHERE id IN (${Prisma.join(sorted.map((id) => Prisma.sql`${id}::uuid`))})
     ORDER BY id FOR UPDATE`;
  if (products.length !== ids.length) throw notFound();
  if (products.some(p => !p.official || p.seller_id !== products[0]!.seller_id)) {
    throw new DomainError("VALIDATION_ERROR", "Choose products from the BeautyBOX shop only.");
  }
  const errors = products
    .filter((p) => p.publish_state === "ARCHIVED")
    .map((p) => ({ field: "productIds", message: `${p.title} is archived.` }));
  const real = products.filter((p) => p.data_origin === "VERIFIED").length;
  if (real !== 0 && real !== products.length) {
    errors.push({
      field: "productIds",
      message: "A bundle cannot mix real products and demo products.",
    });
  }
  if (errors.length)
    throw new DomainError(
      "VALIDATION_ERROR",
      "Some products cannot be in this bundle.",
      { fieldErrors: errors },
    );
  return real ? ("VERIFIED" as const) : ("SYNTHETIC_DEMO" as const);
}

/** Creates a bundle of 2–6 different products, none archived. Real (VERIFIED) and demo
 * products cannot be mixed: the bundle takes the products' origin. */
export async function createBundle(
  staff: StaffIdentity,
  input: BundleInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffBundleView> {
  const startsAt = new Date(input.startsAt);
  const endsAt = input.endsAt ? new Date(input.endsAt) : null;
  const ids = input.productIds;
  let bundleId: string | null = null;
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:bundles`,
      key: idempotencyKey,
      requestHash: requestHash("createBundle", input),
    });
    if (claim.kind === "REPLAY") {
      bundleId = claim.resourceId;
      return;
    }
    validateWindow(input);
    const dataOrigin = await lockBundleProducts(tx, ids);
    const bundle = await tx.bundle.create({
      data: {
        name: input.name.trim(),
        percentOff: input.percentOff,
        startsAt,
        endsAt,
        createdBy: staff.staffId,
        dataOrigin,
        items: {
          create: ids.map((productId, position) => ({ productId, position })),
        },
      },
    });
    bundleId = bundle.id;
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "bundle",
      entityId: bundle.id,
      action: "BUNDLE_CREATED",
      after: {
        name: bundle.name,
        percentOff: bundle.percentOff,
        productIds: ids,
        startsAt: bundle.startsAt.toISOString(),
        endsAt: bundle.endsAt?.toISOString() ?? null,
      },
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "bundle",
      resourceId: bundle.id,
      responseStatus: 201,
    });
  });
  if (!bundleId) throw notFound();
  return getStaffBundle(bundleId);
}

/** Ends a scheduled or live bundle now. Orders already paid keep the saving they had. */
export async function endBundle(
  staff: StaffIdentity,
  bundleId: string,
  body: z.infer<typeof endBundleInput>,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffBundleView> {
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:bundle-end:${bundleId}`,
      key: idempotencyKey,
      requestHash: requestHash("endBundle", body),
    });
    if (claim.kind === "REPLAY") return;
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM commerce.bundles WHERE id = ${bundleId}::uuid FOR UPDATE`;
    if (rows.length === 0) throw notFound();
    const bundle = await tx.bundle.findUniqueOrThrow({
      where: { id: bundleId },
    });
    if (bundle.version !== body.expectedVersion) {
      throw new DomainError(
        "VERSION_CONFLICT",
        "This bundle changed. Reload to see the latest version.",
      );
    }
    const at = now();
    if (statusOf(bundle, at) === "ENDED")
      throw new DomainError(
        "ACTION_NOT_ALLOWED",
        "This bundle has already ended.",
      );
    await tx.bundle.update({
      where: { id: bundleId },
      data: { endedAt: at, version: { increment: 1 } },
    });
    await audit(tx, {
      actor: { type: "STAFF", id: staff.staffId },
      entityType: "bundle",
      entityId: bundleId,
      action: "BUNDLE_ENDED",
      before: { endsAt: bundle.endsAt?.toISOString() ?? null, endedAt: null },
      after: { endedAt: at.toISOString() },
      reason: body.reason,
      requestId,
    });
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "bundle",
      resourceId: bundleId,
      responseStatus: 200,
    });
  });
  return getStaffBundle(bundleId);
}

/** Versioned edits use the same product validation and lock ordering as creation. */
export async function updateBundle(
  staff: StaffIdentity,
  bundleId: string,
  input: UpdateBundleInput,
  idempotencyKey: string,
  requestId: string | null,
): Promise<StaffBundleView> {
  await transaction(async (tx) => {
    const claim = await claimIdempotencyKey(tx, {
      scope: `staff:${staff.staffId}:bundle-update:${bundleId}`,
      key: idempotencyKey,
      requestHash: requestHash("updateBundle", input),
    });
    if (claim.kind === "REPLAY") return;
    validateWindow(input);
    const existing = await tx.bundle.findUnique({
      where: { id: bundleId },
      include: { items: { orderBy: { position: "asc" } } },
    });
    if (!existing) throw notFound();
    const productIds = existing.items.map((i) => i.productId);
    const dataOrigin = await lockBundleProducts(tx, productIds);
    const rows = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM commerce.bundles WHERE id = ${bundleId}::uuid FOR UPDATE`;
    if (!rows.length) throw notFound();
    const bundle = await tx.bundle.findUniqueOrThrow({
      where: { id: bundleId },
      include: { items: { orderBy: { position: "asc" } } },
    });
    if (bundle.version !== input.expectedVersion) {
      throw new DomainError(
        "VERSION_CONFLICT",
        "This bundle changed. Reload to see the latest version.",
      );
    }
    if (statusOf(bundle, now()) === "ENDED")
      throw new DomainError(
        "ACTION_NOT_ALLOWED",
        "This bundle has already ended. Create a new bundle to run it again.",
      );
    const before = {
      name: bundle.name,
      percentOff: bundle.percentOff,
      productIds: bundle.items.map((i) => i.productId),
      startsAt: bundle.startsAt.toISOString(),
      endsAt: bundle.endsAt?.toISOString() ?? null,
    };
    const after = {
      name: input.name.trim(),
      percentOff: input.percentOff,
      productIds,
      startsAt: new Date(input.startsAt).toISOString(),
      endsAt: input.endsAt ? new Date(input.endsAt).toISOString() : null,
    };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      await tx.bundle.update({
        where: { id: bundleId },
        data: {
          name: after.name,
          percentOff: after.percentOff,
          startsAt: new Date(after.startsAt),
          endsAt: after.endsAt ? new Date(after.endsAt) : null,
          dataOrigin,
          version: { increment: 1 },
        },
      });
      await audit(tx, {
        actor: { type: "STAFF", id: staff.staffId },
        entityType: "bundle",
        entityId: bundleId,
        action: "BUNDLE_UPDATED",
        before,
        after,
        reason: input.reason,
        requestId,
      });
    }
    await completeIdempotencyKey(tx, claim.recordId, {
      resourceType: "bundle",
      resourceId: bundleId,
      responseStatus: 200,
    });
  });
  return getStaffBundle(bundleId);
}

// ---- Planned real bundles (scripts/ops/real-bundles.ts) ---------------------------------

export type BundlePlanLine = {
  name: string;
  percentOff: number;
  status: "NEW" | "EXISTS" | "NOT_FOUND" | "NOT_REAL";
  products: { slug: string; id: string | null; title: string | null; regularRwf: number | null }[];
  /** Regular prices added up, and one set at the bundle price (null unless every product is real). */
  regularSumRwf: number | null;
  bundlePriceRwf: number | null;
};

/** What creating the plan would do; reads only. */
export async function planBundles(plan: { name: string; percentOff: number; slugs: string[] }[]): Promise<BundlePlanLine[]> {
  const slugs = [...new Set(plan.flatMap((b) => b.slugs))];
  const settings = await currentSettings(db());
  const products = await db().product.findMany({
    where: { slug: { in: slugs } },
    select: {
      id: true,
      slug: true,
      title: true,
      ...productVisibilitySelect,
      variants: { where: { isActive: true }, select: { priceRwf: true } },
    },
  });
  const bySlug = new Map(products.filter((p) => isProductEligible(p, settings)).map((p) => [p.slug, p]));
  const existing = new Set(
    (await db().bundle.findMany({ where: { dataOrigin: "VERIFIED", name: { in: plan.map((b) => b.name) } }, select: { name: true } })).map(
      (b) => b.name,
    ),
  );
  return plan.map((b) => {
    const list = b.slugs.map((slug) => {
      const p = bySlug.get(slug);
      const regular = p && p.variants.length ? Math.min(...p.variants.map((v) => Number(v.priceRwf))) : null;
      return { slug, id: p?.id ?? null, title: p?.title ?? null, regularRwf: regular, product: p };
    });
    const real = list.every((x) => x.product && x.product.publishState === "PUBLISHED" && x.product.dataOrigin === "VERIFIED" && x.regularRwf !== null);
    const status: BundlePlanLine["status"] = list.some((x) => !x.product)
      ? "NOT_FOUND"
      : !real
        ? "NOT_REAL"
        : existing.has(b.name)
          ? "EXISTS"
          : "NEW";
    return {
      name: b.name,
      percentOff: b.percentOff,
      status,
      products: list.map(({ slug, id, title, regularRwf }) => ({ slug, id, title, regularRwf })),
      regularSumRwf: real ? list.reduce((n, x) => n + x.regularRwf!, 0) : null,
      bundlePriceRwf: real ? list.reduce((n, x) => n + offerUnitPrice(x.regularRwf!, b.percentOff), 0) : null,
    };
  });
}

/** Creates the plan's NEW bundles, starting now with no end, through createBundle. */
export async function applyBundlePlan(staff: StaffIdentity, lines: BundlePlanLine[]): Promise<{ created: number }> {
  let created = 0;
  for (const line of lines) {
    if (line.status !== "NEW") continue;
    await createBundle(
      staff,
      {
        name: line.name,
        percentOff: line.percentOff,
        productIds: line.products.map((p) => p.id!),
        startsAt: now().toISOString(),
        endsAt: null,
      },
      randomUUID(),
      null,
    );
    created++;
  }
  return { created };
}
