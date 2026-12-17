import { slugFrom } from "./vendor-onboarding-form";

export const MAX_PRODUCT_PHOTOS = 5;
export const PRODUCT_PHOTO_MAX_EDGE = 1200;

export function productLinkFrom(title: string, suffix: string): string {
  return (slugFrom(title) || "product") + "-" + suffix.toLowerCase();
}

export function productCodeFrom(shopSlug: string, suffix: string): string {
  const prefix = slugFrom(shopSlug).replaceAll("-", "").slice(0, 4) || "SHOP";
  return (prefix + "-" + suffix).toUpperCase();
}

export function keepAfterFee(priceRwf: bigint, commissionBps: number): bigint {
  return priceRwf - (priceRwf * BigInt(commissionBps) + 5000n) / 10000n;
}
