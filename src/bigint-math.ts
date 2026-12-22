/**
 * Pure-BigInt arithmetic and strict integer parsing primitives.
 *
 * ZERO floating-point literals, ZERO `Math.*`, ZERO `parseFloat` anywhere in this module.
 */

import type { IntegerInput, MicroUsdDecimalString } from "./types.js";

/** 1 USD = 1_000_000 micro-USD. */
export const MICRO_USD_PER_USD = 1_000_000n;

/** 1 MTok = 1_000_000 tokens. */
export const TOKENS_PER_MTOK = 1_000_000n;

/** Basis-point denominator: 100.00% = 10_000 bps. */
export const BPS_SCALE = 10_000n;

/**
 * Maximum magnitude safe for Cloudflare DO SQLite `INTEGER` column reads into JS `Number`
 * (`2^53 - 1 = 9_007_199_254_740_991n`). Larger accumulators MUST persist as decimal `TEXT`.
 */
export const MAX_SAFE_SQLITE_INTEGER_BIGINT = 9_007_199_254_740_991n;

const UNSIGNED_DECIMAL_PATTERN = /^[0-9]+$/;
const SIGNED_DECIMAL_PATTERN = /^-?[0-9]+$/;

/**
 * Parses a canonical signed or unsigned decimal integer string into `BigInt`.
 * Strictly rejects floats, scientific notation, whitespace, or non-numeric characters.
 */
export function parseMicroUsdString(raw: MicroUsdDecimalString): bigint {
  if (typeof raw !== "string" || !SIGNED_DECIMAL_PATTERN.test(raw)) {
    throw new RangeError(`Invalid micro-USD decimal integer string: "${String(raw)}"`);
  }
  return BigInt(raw);
}

/**
 * Formats a `BigInt` micro-USD amount into a canonical base-10 string.
 */
export function formatMicroUsdString(amountMicroUsd: bigint): MicroUsdDecimalString {
  return amountMicroUsd.toString(10);
}

/**
 * Parses a strictly non-negative integer input (`bigint`, safe integer `number`, or unsigned
 * base-10 `string`) into `BigInt`. Rejects floats, NaN, Infinity, scientific notation, and negatives.
 */
export function parseNonNegativeBigInt(value: IntegerInput, label = "value"): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new RangeError(`${label} must be non-negative (got ${value.toString(10)})`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(
        `${label} must be a non-negative safe integer (got ${String(value)})`,
      );
    }
    return BigInt(value);
  }
  if (typeof value === "string") {
    if (!UNSIGNED_DECIMAL_PATTERN.test(value)) {
      throw new RangeError(
        `${label} must be a non-negative decimal integer string (got "${value}")`,
      );
    }
    return BigInt(value);
  }
  throw new TypeError(`${label} must be bigint, safe integer number, or decimal string`);
}

/**
 * Parses a strictly positive integer (`>= 1n`) into `BigInt`.
 */
export function parsePositiveBigInt(value: IntegerInput, label = "value"): bigint {
  const parsed = parseNonNegativeBigInt(value, label);
  if (parsed <= 0n) {
    throw new RangeError(`${label} must be strictly positive (got ${parsed.toString(10)})`);
  }
  return parsed;
}

/** Pure-BigInt `floor(numerator / denominator)` for `numerator >= 0n`, `denominator > 0n`. */
export function floorDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n) {
    throw new RangeError("floorDiv requires a non-negative numerator");
  }
  if (denominator <= 0n) {
    throw new RangeError("floorDiv requires a strictly positive denominator");
  }
  return numerator / denominator;
}

/** Pure-BigInt `ceil(numerator / denominator)` for `numerator >= 0n`, `denominator > 0n`. */
export function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (numerator < 0n) {
    throw new RangeError("ceilDiv requires a non-negative numerator");
  }
  if (denominator <= 0n) {
    throw new RangeError("ceilDiv requires a strictly positive denominator");
  }
  if (numerator === 0n) {
    return 0n;
  }
  return (numerator + denominator - 1n) / denominator;
}

/** Pure-BigInt `floor((a * b) / denominator)` with arbitrary-precision intermediate product. */
export function mulDivFloor(a: bigint, b: bigint, denominator: bigint): bigint {
  if (a < 0n || b < 0n) {
    throw new RangeError("mulDivFloor requires non-negative operands");
  }
  return floorDiv(a * b, denominator);
}

/** Pure-BigInt `ceil((a * b) / denominator)` with arbitrary-precision intermediate product. */
export function mulDivCeil(a: bigint, b: bigint, denominator: bigint): bigint {
  if (a < 0n || b < 0n) {
    throw new RangeError("mulDivCeil requires non-negative operands");
  }
  return ceilDiv(a * b, denominator);
}

export function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}
