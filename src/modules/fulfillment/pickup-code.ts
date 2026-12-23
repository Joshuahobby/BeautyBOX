import "server-only";
import { randomInt, timingSafeEqual } from "node:crypto";
import { decryptField, encryptField, hashToken } from "@/server/crypto";

export const MAX_PICKUP_CODE_ATTEMPTS = 5;

const FOUR_DIGITS = /^\d{4}$/;

function assertStopId(stopId: string): void {
  if (!stopId.trim()) {
    throw new RangeError("Stop ID must be a non-empty string");
  }
}

function assertCode(code: string): void {
  if (!FOUR_DIGITS.test(code)) {
    throw new RangeError("Pickup code must be exactly four decimal digits");
  }
}

export function generatePickupCode(): string {
  return randomInt(0, 10_000).toString().padStart(4, "0");
}

export function hashPickupCode(stopId: string, code: string): string {
  assertStopId(stopId);
  assertCode(code);
  const digest = hashToken(`pickup-code:${stopId}:${code}`);
  return Buffer.from(digest, "base64url").toString("hex");
}

export function verifyPickupCodeHash(stopId: string, code: string, expectedHash: string): boolean {
  if (!stopId.trim() || !FOUR_DIGITS.test(code) || !/^[a-f0-9]{64}$/i.test(expectedHash)) return false;
  const actual = Buffer.from(hashPickupCode(stopId, code), "hex");
  return timingSafeEqual(actual, Buffer.from(expectedHash, "hex"));
}

export function encryptPickupCode(code: string): string {
  assertCode(code);
  return encryptField(code);
}

export function decryptPickupCode(ciphertext: string): string {
  const plain = decryptField(ciphertext);
  assertCode(plain);
  return plain;
}

export function formatSpacedPickupCode(code: string): string {
  assertCode(code);
  return code.split("").join("  ");
}

export function pickupCodeAriaLabel(code: string): string {
  assertCode(code);
  return `Rider pickup code: ${code.split("").join(", ")}`;
}
