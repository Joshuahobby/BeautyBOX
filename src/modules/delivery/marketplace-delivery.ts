import type { GeoPoint } from "@/adapters/routing/types";
import { DomainError } from "@/modules/shared/errors";
import { haversineMetres } from "./bands";

type Seller = { sellerId: string; sellerType: "FIRST_PARTY" | "THIRD_PARTY" };
type DeliveryLeg = Seller & { legBandFeeRwf: bigint; distanceMetres: number };
type ParcelLine = { quantity: number; parcelClass: "STANDARD" | "BULKY" | "SPECIAL_HANDLING" };
type BagLimits = { maxBagTotalUnits: number; maxBagBulkyItems: number };

export function countThirdPartySellers(sellers: readonly Seller[]): number {
  const vendors = new Set<string>();
  for (const seller of sellers) {
    if (seller.sellerType === "THIRD_PARTY") vendors.add(seller.sellerId);
  }
  return vendors.size;
}

export function assertVendorCap(sellers: readonly Seller[], maxThirdPartyVendors: number): void {
  if (!Number.isSafeInteger(maxThirdPartyVendors) || maxThirdPartyVendors < 0) {
    throw new RangeError("Maximum third-party shop count must be a non-negative whole number");
  }
  if (countThirdPartySellers(sellers) > maxThirdPartyVendors) {
    throw new DomainError("VALIDATION_ERROR", `Choose up to ${maxThirdPartyVendors} shops in addition to BeautyBOX Official.`);
  }
}

export function maxInterVendorSpreadKm(origins: readonly GeoPoint[]): number {
  let widestMetres = 0;
  for (const [index, origin] of origins.entries()) {
    for (let j = index + 1; j < origins.length; j++) {
      widestMetres = Math.max(widestMetres, haversineMetres(origin, origins[j]!));
    }
  }
  return widestMetres / 1000;
}

export function assertInterVendorSpread(origins: readonly GeoPoint[], maxSpreadKm: number): void {
  if (!Number.isFinite(maxSpreadKm) || maxSpreadKm < 0) {
    throw new RangeError("Maximum inter-vendor spread must be a non-negative finite number");
  }
  const spread = maxInterVendorSpreadKm(origins);
  // Allow for floating-point noise at the inclusive boundary (12 km can give 12.000000000000009).
  if (!Number.isFinite(spread) || spread - maxSpreadKm > 1e-12) {
    throw new DomainError("VALIDATION_ERROR", "These shops are too far apart for one delivery.");
  }
}

export function assertBagParcelCapacity(lines: readonly ParcelLine[], limits: BagLimits): void {
  if (
    !Number.isSafeInteger(limits.maxBagTotalUnits) || limits.maxBagTotalUnits < 1 ||
    !Number.isSafeInteger(limits.maxBagBulkyItems) || limits.maxBagBulkyItems < 0
  ) {
    throw new RangeError("Bag parcel limits must be valid non-negative whole numbers (total units at least 1)");
  }
  let units = 0;
  let bulky = 0;
  for (const { quantity, parcelClass } of lines) {
    if (!Number.isSafeInteger(quantity) || quantity < 1) {
      throw new DomainError("VALIDATION_ERROR", "Each item needs a positive whole quantity.");
    }
    if (parcelClass === "SPECIAL_HANDLING") {
      throw new DomainError("VALIDATION_ERROR", "Items needing special handling cannot travel in this bag.");
    }
    units += quantity;
    if (parcelClass === "BULKY") bulky += quantity;
  }
  if (units > limits.maxBagTotalUnits || bulky > limits.maxBagBulkyItems) {
    throw new DomainError("VALIDATION_ERROR", `One bag holds up to ${limits.maxBagTotalUnits} items, including up to ${limits.maxBagBulkyItems} bulky items.`);
  }
}

export function planMultiOriginDelivery(legs: readonly DeliveryLeg[], extraStopRateRwf: bigint) {
  if (extraStopRateRwf < 0n) throw new RangeError("The extra stop rate cannot be negative");
  const sellers = new Set<string>();
  let primary: DeliveryLeg | undefined;
  for (const leg of legs) {
    if (!leg.sellerId) {
      throw new RangeError("Each delivery leg needs a seller ID");
    }
    if (sellers.has(leg.sellerId)) {
      throw new RangeError(`Duplicate delivery leg for seller ${leg.sellerId}`);
    }
    if (leg.legBandFeeRwf < 0n || !Number.isFinite(leg.distanceMetres) || leg.distanceMetres < 0) {
      throw new RangeError("Each delivery leg needs a non-negative distance and fee");
    }
    sellers.add(leg.sellerId);
    if (!primary || leg.distanceMetres > primary.distanceMetres ||
        (leg.distanceMetres === primary.distanceMetres && leg.sellerId < primary.sellerId)) {
      primary = leg;
    }
  }
  if (!primary) throw new DomainError("VALIDATION_ERROR", "Delivery requires at least one shop.");

  const extraStops = Math.max(0, sellers.size - 1);
  const extraStopFeeRwf = extraStopRateRwf * BigInt(extraStops);
  return {
    primarySellerId: primary.sellerId,
    primaryBandFeeRwf: primary.legBandFeeRwf,
    extraStopFeeRwf,
    totalDeliveryRwf: primary.legBandFeeRwf + extraStopFeeRwf,
  };
}
