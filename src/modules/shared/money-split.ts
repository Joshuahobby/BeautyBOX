// Exact money math for the marketplace financial core (Phase 2 M3a, spec §4.3.D and §5.1).
// Every amount is a whole-RWF bigint. Nothing here touches the database or the clock, so each
// function is deterministic: the same inputs always give the same split.

/** A balance that may be negative (a seller can owe BeautyBOX). Never pass it to `toRwf`. */
export type SignedRwf = bigint;

const BPS_DENOMINATOR = 10_000n;
const HALF_BPS = 5_000n;

function requireNonNegative(value: bigint, name: string): void {
  if (value < 0n) throw new RangeError(`${name} must not be negative`);
}

function requirePositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`${name} must be a positive whole number`);
}

/** Commission on a slice subtotal, in whole RWF, rounded half up: `(subtotal * bps + 5000) / 10000`. */
export function commissionFor(subtotalRwf: bigint, bps: number): bigint {
  requireNonNegative(subtotalRwf, "subtotalRwf");
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new RangeError("bps must be a whole number from 0 to 10000");
  return (subtotalRwf * BigInt(bps) + HALF_BPS) / BPS_DENOMINATOR;
}

/**
 * Splits `total` in proportion to `weights`, with parts that always add up to `total`. Each
 * part starts at its floored share; the leftover units go one each to the largest fractional
 * parts, and a tie goes to the lower index. A zero weight never receives a unit.
 */
export function splitLargestRemainder(total: bigint, weights: readonly bigint[]): bigint[] {
  requireNonNegative(total, "total");
  for (const weight of weights) requireNonNegative(weight, "weight");
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0n);
  if (weightSum === 0n) {
    if (total === 0n) return weights.map(() => 0n);
    throw new RangeError("A total cannot be split over zero weight");
  }
  const parts = weights.map((weight) => (total * weight) / weightSum);
  const remainders = weights.map((weight, index) => ({ index, remainder: (total * weight) % weightSum }));
  let leftover = total - parts.reduce((sum, part) => sum + part, 0n);
  remainders.sort((a, b) => (a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1));
  for (const { index, remainder } of remainders) {
    if (leftover === 0n) break;
    if (remainder === 0n) break; // a zero fractional part never takes a leftover unit
    parts[index] = (parts[index] ?? 0n) + 1n;
    leftover -= 1n;
  }
  return parts;
}

/**
 * Shares a slice's commission over its lines in proportion to the line totals. Lines are
 * taken in `id` ascending order (plain code-unit order), so the same lines always get the same
 * amounts. The returned map is in that order.
 */
export function lineCommissions(
  commissionRwf: bigint,
  lines: readonly { id: string; lineTotalRwf: bigint }[],
): Map<string, bigint> {
  const sorted = [...lines].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const parts = splitLargestRemainder(commissionRwf, sorted.map((line) => line.lineTotalRwf));
  const result = new Map<string, bigint>();
  sorted.forEach((line, index) => {
    if (result.has(line.id)) throw new RangeError(`Line ${line.id} appears twice`);
    result.set(line.id, parts[index] ?? 0n);
  });
  return result;
}

/** Splits a line total over its units: equal shares, the remainder going to the lowest unit numbers. */
export function unitAmounts(total: bigint, quantity: number): bigint[] {
  requireNonNegative(total, "total");
  requirePositiveInteger(quantity, "quantity");
  const units = BigInt(quantity);
  const base = total / units;
  const extra = Number(total % units);
  return Array.from({ length: quantity }, (_, index) => (index < extra ? base + 1n : base));
}

/**
 * The unit numbers (1-based, inclusive) that a return of `quantity` units takes when `already`
 * units of the line were returned before. Units are consumed from the highest number down, so
 * returns taken one after another cover every unit exactly once. Throws `RangeError` past the line.
 */
export function takeUnits(already: number, quantity: number, lineQuantity: number): { firstUnit: number; lastUnit: number } {
  if (!Number.isSafeInteger(already) || already < 0) throw new RangeError("already must be a non-negative whole number");
  requirePositiveInteger(quantity, "quantity");
  requirePositiveInteger(lineQuantity, "lineQuantity");
  if (already + quantity > lineQuantity) throw new RangeError("A return cannot take more units than were ordered");
  const lastUnit = lineQuantity - already;
  return { firstUnit: lastUnit - quantity + 1, lastUnit };
}

/** Sums the amounts of units `firstUnit` to `lastUnit` (1-based, inclusive) of a line's `unitAmounts`. */
export function sumUnits(amounts: bigint[], firstUnit: number, lastUnit: number): bigint {
  if (!Number.isSafeInteger(firstUnit) || !Number.isSafeInteger(lastUnit) || firstUnit < 1 || lastUnit < firstUnit || lastUnit > amounts.length) {
    throw new RangeError("The unit range is outside the line");
  }
  let sum = 0n;
  for (let unit = firstUnit; unit <= lastUnit; unit += 1) sum += amounts[unit - 1] ?? 0n;
  return sum;
}

/** Adds amounts that may be negative, exactly. */
export function signedSum(values: readonly bigint[]): SignedRwf {
  return values.reduce((sum, value) => sum + value, 0n);
}

/** Converts a settings `Int` to RWF once. Settings must be safe, non-negative whole numbers. */
export function settingRwf(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("A setting amount must be a non-negative whole number");
  return BigInt(value);
}

/**
 * The delivery fee that remains after a slice is cancelled (spec §5.1, "monotonic remaining
 * delivery fee guard"). Not overridden: the dearest remaining leg plus the extra-stop rate for
 * every other leg, or 0 when no leg is left. Overridden by staff (20 km or more): the agreed
 * fee stays until no leg remains, then it is 0.
 */
export function remainingDeliveryRwf(input: {
  activeLegs: bigint[];
  extraStopRateRwf: bigint;
  overridden: boolean;
  currentEffectiveRwf: bigint;
}): bigint {
  requireNonNegative(input.extraStopRateRwf, "extraStopRateRwf");
  requireNonNegative(input.currentEffectiveRwf, "currentEffectiveRwf");
  for (const leg of input.activeLegs) requireNonNegative(leg, "leg fee");
  if (input.activeLegs.length === 0) return 0n;
  if (input.overridden) return input.currentEffectiveRwf;
  const dearest = input.activeLegs.reduce((max, leg) => (leg > max ? leg : max), 0n);
  return dearest + input.extraStopRateRwf * BigInt(input.activeLegs.length - 1);
}
