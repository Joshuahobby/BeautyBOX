import "server-only";
import { randomInt, timingSafeEqual } from "node:crypto";
import { decryptField, encryptField, hashToken } from "@/server/crypto";

export const MAX_PICKUP_CODE_ATTEMPTS = 5;

export function generatePickupCode(): string {
  return randomInt(0, 10_000).toString().padStart(4, "0");
}

export function hashPickupCode(stopId: string, code: string): string {
  const digest = hashToken(`pickup-code:${stopId}:${code}`);
  return Buffer.from(digest, "base64url").toString("hex");
}

export function verifyPickupCodeHash(stopId: string, code: string, expectedHash: string): boolean {
  if (!/^\d{4}$/.test(code) || !/^[a-f0-9]{64}$/i.test(expectedHash)) return false;
  const actual = Buffer.from(hashPickupCode(stopId, code), "hex");
  return timingSafeEqual(actual, Buffer.from(expectedHash, "hex"));
}

export function encryptPickupCode(code: string): string {
  return encryptField(code);
}

export function decryptPickupCode(ciphertext: string): string {
  return decryptField(ciphertext);
}

export function formatSpacedPickupCode(code: string): string {
  return code.split("").join("  ");
}

export function pickupCodeAriaLabel(code: string): string {
  return `Rider pickup code: ${code.split("").join(", ")}`;
}
