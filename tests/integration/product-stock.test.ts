import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { db, transaction } from "@/server/db";
import {
  applyStockImport,
  adjustStock,
  listProductStockLots,
  previewStockImport,
  type ImportRow,
} from "@/modules/inventory/admin";
import { applyLotDelta } from "@/modules/inventory/stock";
import type { StaffIdentity } from "@/modules/staff/identity";
import {
  expectDomainError,
  key,
  resetDatabase,
  seedShop,
  type Shop,
} from "./harness";

let shop: Shop;
let staff: StaffIdentity;
beforeEach(async () => {
  await resetDatabase();
  shop = await seedShop();
  const authUserId = randomUUID();
  const member = await db().staffMember.create({
    data: {
      authUserId,
      email: `${authUserId}@example.test`,
      displayName: "Stock operations",
      role: "OPERATIONS",
    },
  });
  staff = {
    staffId: member.id,
    authUserId,
    role: member.role,
    displayName: member.displayName,
    email: member.email,
    roleVersion: member.roleVersion,
  };
  await db().product.update({
    where: { id: shop.lipRoyal.productId },
    data: {
      dataOrigin: "VERIFIED",
      contentReviewedAt: new Date(),
      contentReviewedBy: member.id,
    },
  });
});

function row(): ImportRow {
  return {
    sku: "T-LIP-ROYAL",
    expectedVariantId: shop.lipRoyal.id,
    quantityOnHand: 5,
    ownership: "OWNED",
    supplierId: null,
    agreementReference: null,
    batchReference: "PRODUCT-PAGE-COUNT",
    expiryDate: null,
    unitCostRwf: null,
  };
}

it("receives stock only for the chosen option and lists only that product's lots", async () => {
  const preview = await previewStockImport(staff, [row()], key(), null);
  expect(preview.state).toBe("READY");
  const applyKey = key();
  await applyStockImport(
    staff,
    preview.id,
    { sourceHash: preview.sourceHash, reason: "Count sheet" },
    applyKey,
    null,
  );
  await applyStockImport(
    staff,
    preview.id,
    { sourceHash: preview.sourceHash, reason: "Count sheet" },
    applyKey,
    null,
  );
  const lots = await listProductStockLots(shop.lipRoyal.productId);
  expect(lots.filter((lot) => lot.variantId === shop.lipRoyal.id)).toHaveLength(
    1,
  );
  expect(lots.find((lot) => lot.variantId === shop.lipRoyal.id)?.onHand).toBe(
    5,
  );
  expect(
    lots.every((lot) =>
      [shop.lipRoyal.id, shop.lipBrownie.id].includes(lot.variantId),
    ),
  ).toBe(true);
});

it("rejects a SKU rebound to another option after the preview", async () => {
  const preview = await previewStockImport(staff, [row()], key(), null);
  expect(preview.state).toBe("READY");
  await db().variant.update({
    where: { id: shop.lipRoyal.id },
    data: { sku: "T-LIP-RENAMED" },
  });
  await db().variant.update({
    where: { id: shop.lipBrownie.id },
    data: { sku: "T-LIP-ROYAL" },
  });
  await expectDomainError(
    applyStockImport(
      staff,
      preview.id,
      { sourceHash: preview.sourceHash, reason: "Count sheet" },
      key(),
      null,
    ),
    "ACTION_NOT_ALLOWED",
  );
  expect(
    await db().inventoryLot.count({
      where: { batchReference: "PRODUCT-PAGE-COUNT" },
    }),
  ).toBe(0);
  const stale = await previewStockImport(staff, [row()], key(), null);
  expect(stale.state).toBe("INVALID");
  expect(
    stale.errors.some((error) => error.message.includes("no longer belongs")),
  ).toBe(true);
});

it("protects reserved units and replays a successful adjustment without a second movement", async () => {
  const preview = await previewStockImport(staff, [row()], key(), null);
  await applyStockImport(
    staff,
    preview.id,
    { sourceHash: preview.sourceHash, reason: "Count sheet" },
    key(),
    null,
  );
  const lot = await db().inventoryLot.findFirstOrThrow({
    where: {
      variantId: shop.lipRoyal.id,
      batchReference: "PRODUCT-PAGE-COUNT",
    },
  });
  await transaction((tx) =>
    applyLotDelta(
      tx,
      lot.id,
      { onHand: 0, reserved: 4, committed: 0 },
      {
        type: "RESERVE",
        reason: "Synthetic test reservation",
        actor: { type: "SYSTEM", id: null },
      },
    ),
  );
  const current = await db().inventoryLot.findUniqueOrThrow({
    where: { id: lot.id },
  });
  await expectDomainError(
    adjustStock(
      staff,
      {
        lotId: lot.id,
        expectedVersion: current.version,
        quantityDelta: -2,
        reason: "Damaged",
        reference: "count-1",
      },
      key(),
      null,
    ),
    "ACTION_NOT_ALLOWED",
  );
  const request = {
    lotId: lot.id,
    expectedVersion: current.version,
    quantityDelta: -1,
    reason: "Damaged",
    reference: "count-2",
  };
  const requestKey = key();
  await adjustStock(staff, request, requestKey, null);
  await adjustStock(staff, request, requestKey, null);
  const after = await db().inventoryLot.findUniqueOrThrow({
    where: { id: lot.id },
  });
  expect([after.quantityOnHand, after.reservedQty]).toEqual([4, 4]);
  expect(
    await db().inventoryMovement.count({
      where: { lotId: lot.id, type: "ADJUSTMENT" },
    }),
  ).toBe(1);
});
