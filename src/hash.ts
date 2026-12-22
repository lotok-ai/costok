/**
 * Pure Web Standard SHA-256 hashing (`crypto.subtle`) — works identically across
 * Cloudflare Workers, Node.js LTS, Bun, and Deno with zero third-party dependencies.
 */

import { canonicalizeJson } from "./canonical-json.js";
import type { PriceBundle } from "./types.js";

const HEX_DIGITS = "0123456789abcdef";
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

export function bytesToLowerHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    out += HEX_DIGITS[(byte >> 4) & 0x0f] ?? "0";
    out += HEX_DIGITS[byte & 0x0f] ?? "0";
  }
  return out;
}

export async function sha256HexFromBytes(bytes: Uint8Array): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error("Web Standard crypto.subtle is unavailable in this runtime");
  }
  // Copy into a standalone ArrayBuffer to satisfy strict BufferSource typing across TS 7 / DOM lib.
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await subtle.digest("SHA-256", copy.buffer);
  return bytesToLowerHex(new Uint8Array(digest));
}

export async function sha256HexFromString(text: string): Promise<string> {
  const encoded = new TextEncoder().encode(text);
  return sha256HexFromBytes(encoded);
}

/**
 * Computes the deterministic lowercase 64-char hex SHA-256 digest of a `PriceBundle`
 * over its UTF-8 `canonicalizeJson(bundle)` representation.
 */
export async function computePriceBundleSha256(bundle: PriceBundle): Promise<string> {
  const canonical = canonicalizeJson(bundle, { strictIntegers: true });
  return sha256HexFromString(canonical);
}

export function isValidSha256Hex(value: string): boolean {
  return SHA256_HEX_PATTERN.test(value);
}

export async function verifyPriceBundleSha256(
  bundle: PriceBundle,
  expectedSha256: string,
): Promise<boolean> {
  const normalized = expectedSha256.trim().toLowerCase();
  if (!isValidSha256Hex(normalized)) {
    return false;
  }
  const actual = await computePriceBundleSha256(bundle);
  return actual === normalized;
}
