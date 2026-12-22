/**
 * Runtime validation and O(1) lookup for versioned `costok` price bundles.
 *
 * Zero third-party schema dependencies (no Zod/Ajv) so bundle size stays minimal
 * across Cloudflare Workers, Node.js, Bun, and Deno.
 */

import { parseNonNegativeBigInt, parsePositiveBigInt } from "./bigint-math.js";
import type { ModelPricingEntry, PriceBundle } from "./types.js";

const MODEL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const PROVIDER_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BUNDLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const ISO_UTC_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const UNSIGNED_DECIMAL_STRING_PATTERN = /^[0-9]+$/;

const MIN_CONTEXT_WINDOW_TOKENS = 1_024;
const MAX_CONTEXT_WINDOW_TOKENS = 100_000_000;
const MIN_E2_MULTIPLIER_BPS = 10_000;
const MAX_E2_MULTIPLIER_BPS = 100_000;

export class PriceBundleValidationError extends Error {
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Invalid costok price bundle (${String(errors.length)} error(s)):\n- ${errors.join("\n- ")}`);
    this.name = "PriceBundleValidationError";
    this.errors = errors;
  }
}

export interface ValidatePriceBundleOptions {
  /** Require `bundle.models` to be sorted deterministically by `(provider_slug, canonical_model_slug)`. Default: `false` (strictly `true` in GitOps CI). */
  readonly requireSortedModels?: boolean;
}

export interface PriceBundleCheckResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export function formatModelPairKey(canonicalModelSlug: string, providerSlug: string): string {
  return `${canonicalModelSlug}:${providerSlug}`;
}

export function compareModelOrder(
  a: Pick<ModelPricingEntry, "provider_slug" | "canonical_model_slug">,
  b: Pick<ModelPricingEntry, "provider_slug" | "canonical_model_slug">,
): number {
  if (a.provider_slug < b.provider_slug) return -1;
  if (a.provider_slug > b.provider_slug) return 1;
  if (a.canonical_model_slug < b.canonical_model_slug) return -1;
  if (a.canonical_model_slug > b.canonical_model_slug) return 1;
  return 0;
}

function isValidHttpsUrl(raw: unknown): boolean {
  if (typeof raw !== "string" || raw.length === 0) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidIsoTimestamp(raw: unknown): boolean {
  if (typeof raw !== "string" || !ISO_UTC_PATTERN.test(raw)) {
    return false;
  }
  const parsedMs = Date.parse(raw);
  return Number.isFinite(parsedMs);
}

function validateRateString(
  raw: unknown,
  fieldLabel: string,
  allowZero: boolean,
  errors: string[],
): bigint | null {
  if (typeof raw !== "string" || !UNSIGNED_DECIMAL_STRING_PATTERN.test(raw)) {
    errors.push(`${fieldLabel} must be an unsigned decimal integer string (got ${JSON.stringify(raw)})`);
    return null;
  }
  try {
    const val = allowZero
      ? parseNonNegativeBigInt(raw, fieldLabel)
      : parsePositiveBigInt(raw, fieldLabel);
    return val;
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
    return null;
  }
}

function validateModelEntry(
  raw: unknown,
  index: number,
  errors: string[],
): ModelPricingEntry | null {
  const prefix = `models[${String(index)}]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    errors.push(`${prefix} must be a JSON object`);
    return null;
  }

  const m = raw as Record<string, unknown>;

  if (typeof m["canonical_model_slug"] !== "string" || !MODEL_SLUG_PATTERN.test(m["canonical_model_slug"])) {
    errors.push(
      `${prefix}.canonical_model_slug invalid: ${JSON.stringify(m["canonical_model_slug"])}`,
    );
  }
  if (typeof m["provider_slug"] !== "string" || !PROVIDER_SLUG_PATTERN.test(m["provider_slug"])) {
    errors.push(`${prefix}.provider_slug invalid: ${JSON.stringify(m["provider_slug"])}`);
  }

  const inputRate = validateRateString(
    m["input_micro_usd_per_mtok"],
    `${prefix}.input_micro_usd_per_mtok`,
    false,
    errors,
  );
  const outputRate = validateRateString(
    m["output_micro_usd_per_mtok"],
    `${prefix}.output_micro_usd_per_mtok`,
    false,
    errors,
  );
  const cacheReadRate = validateRateString(
    m["cache_read_micro_usd_per_mtok"],
    `${prefix}.cache_read_micro_usd_per_mtok`,
    true,
    errors,
  );
  if (m["cache_write_5m_micro_usd_per_mtok"] !== undefined) {
    validateRateString(
      m["cache_write_5m_micro_usd_per_mtok"],
      `${prefix}.cache_write_5m_micro_usd_per_mtok`,
      true,
      errors,
    );
  }

  if (inputRate !== null && cacheReadRate !== null && cacheReadRate > inputRate) {
    errors.push(
      `${prefix}.cache_read_micro_usd_per_mtok (${cacheReadRate.toString(10)}) exceeds input_micro_usd_per_mtok (${inputRate.toString(10)})`,
    );
  }
  if (outputRate !== null && outputRate <= 0n) {
    errors.push(`${prefix}.output_micro_usd_per_mtok must be > 0`);
  }

  const ctxWindow = m["context_window_tokens"];
  const maxOutput = m["max_output_tokens"];
  if (
    typeof ctxWindow !== "number" ||
    !Number.isSafeInteger(ctxWindow) ||
    ctxWindow < MIN_CONTEXT_WINDOW_TOKENS ||
    ctxWindow > MAX_CONTEXT_WINDOW_TOKENS
  ) {
    errors.push(
      `${prefix}.context_window_tokens must be a safe integer in [${String(MIN_CONTEXT_WINDOW_TOKENS)}, ${String(MAX_CONTEXT_WINDOW_TOKENS)}]`,
    );
  }
  if (
    typeof maxOutput !== "number" ||
    !Number.isSafeInteger(maxOutput) ||
    maxOutput < 1
  ) {
    errors.push(`${prefix}.max_output_tokens must be a positive safe integer`);
  } else if (
    typeof ctxWindow === "number" &&
    Number.isSafeInteger(ctxWindow) &&
    maxOutput > ctxWindow
  ) {
    errors.push(
      `${prefix}.max_output_tokens (${String(maxOutput)}) exceeds context_window_tokens (${String(ctxWindow)})`,
    );
  }

  if (typeof m["reasoning_included_in_output"] !== "boolean") {
    errors.push(`${prefix}.reasoning_included_in_output must be a boolean`);
  }

  const e2Mult = m["e2_fallback_multiplier_bps"];
  if (
    typeof e2Mult !== "number" ||
    !Number.isSafeInteger(e2Mult) ||
    e2Mult < MIN_E2_MULTIPLIER_BPS ||
    e2Mult > MAX_E2_MULTIPLIER_BPS
  ) {
    errors.push(
      `${prefix}.e2_fallback_multiplier_bps must be a safe integer in [${String(MIN_E2_MULTIPLIER_BPS)}, ${String(MAX_E2_MULTIPLIER_BPS)}]`,
    );
  }

  if (!isValidIsoTimestamp(m["effective_from_iso"])) {
    errors.push(
      `${prefix}.effective_from_iso must be a valid ISO-8601 timestamp (got ${JSON.stringify(m["effective_from_iso"])})`,
    );
  }
  if (!isValidHttpsUrl(m["source_url"])) {
    errors.push(
      `${prefix}.source_url must be a valid https:// URL (got ${JSON.stringify(m["source_url"])})`,
    );
  }

  if (m["price_change_override"] !== undefined) {
    const ov = m["price_change_override"];
    if (typeof ov !== "object" || ov === null || Array.isArray(ov)) {
      errors.push(`${prefix}.price_change_override must be an object`);
    } else {
      const ovRec = ov as Record<string, unknown>;
      if (typeof ovRec["reason"] !== "string" || ovRec["reason"].trim().length < 5) {
        errors.push(`${prefix}.price_change_override.reason must be a descriptive string (>= 5 chars)`);
      }
      if (typeof ovRec["approved_by"] !== "string" || ovRec["approved_by"].trim().length < 2) {
        errors.push(`${prefix}.price_change_override.approved_by must be a non-empty string`);
      }
      if (!isValidHttpsUrl(ovRec["source_url"])) {
        errors.push(`${prefix}.price_change_override.source_url must be a valid https:// URL`);
      }
    }
  }

  return raw as ModelPricingEntry;
}

/**
 * Non-throwing price bundle validator returning `{ valid, errors }`.
 */
export function checkPriceBundle(
  raw: unknown,
  options?: ValidatePriceBundleOptions,
): PriceBundleCheckResult {
  const errors: string[] = [];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { valid: false, errors: ["Price bundle root must be a JSON object"] };
  }

  const doc = raw as Record<string, unknown>;

  if (typeof doc["schema_version"] !== "string" || !SEMVER_PATTERN.test(doc["schema_version"])) {
    errors.push(`schema_version must be a semver string (got ${JSON.stringify(doc["schema_version"])})`);
  }
  if (typeof doc["bundle_id"] !== "string" || !BUNDLE_ID_PATTERN.test(doc["bundle_id"])) {
    errors.push(`bundle_id invalid: ${JSON.stringify(doc["bundle_id"])}`);
  }
  if (typeof doc["engine_version"] !== "string" || !SEMVER_PATTERN.test(doc["engine_version"])) {
    errors.push(`engine_version must be a semver string (got ${JSON.stringify(doc["engine_version"])})`);
  }
  if (!isValidIsoTimestamp(doc["effective_from_iso"])) {
    errors.push(
      `effective_from_iso must be a valid ISO-8601 timestamp (got ${JSON.stringify(doc["effective_from_iso"])})`,
    );
  }
  if (doc["currency"] !== "USD") {
    errors.push(`currency must be "USD" (got ${JSON.stringify(doc["currency"])})`);
  }
  if (doc["unit"] !== "micro_usd_per_mtok") {
    errors.push(`unit must be "micro_usd_per_mtok" (got ${JSON.stringify(doc["unit"])})`);
  }

  const models = doc["models"];
  if (!Array.isArray(models) || models.length === 0) {
    errors.push("models must be a non-empty array");
  } else {
    const seenPairs = new Set<string>();
    let prev: ModelPricingEntry | null = null;
    for (let i = 0; i < models.length; i += 1) {
      const entry = validateModelEntry(models[i], i, errors);
      if (
        entry &&
        typeof entry.canonical_model_slug === "string" &&
        typeof entry.provider_slug === "string"
      ) {
        const pairKey = formatModelPairKey(entry.canonical_model_slug, entry.provider_slug);
        if (seenPairs.has(pairKey)) {
          errors.push(`Duplicate (canonical_model_slug, provider_slug) pair: "${pairKey}"`);
        }
        seenPairs.add(pairKey);

        if (options?.requireSortedModels && prev !== null) {
          if (compareModelOrder(prev, entry) > 0) {
            errors.push(
              `models array is not sorted by (provider_slug, canonical_model_slug) at index ${String(i)} ("${entry.provider_slug}/${entry.canonical_model_slug}" after "${prev.provider_slug}/${prev.canonical_model_slug}")`,
            );
          }
        }
        prev = entry;
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Validates and narrows an arbitrary value to a `PriceBundle`. Throws `PriceBundleValidationError`
 * on any violation (Fail-Closed).
 */
export function validatePriceBundle(
  raw: unknown,
  options?: ValidatePriceBundleOptions,
): PriceBundle {
  const result = checkPriceBundle(raw, options);
  if (!result.valid) {
    throw new PriceBundleValidationError(result.errors);
  }
  return raw as PriceBundle;
}

/**
 * Builds an immutable O(1) lookup map keyed by `"<canonical_model_slug>:<provider_slug>"`
 * suitable for permanent per-`price_hash` isolate caching in `lotok-core` and `lotok-gateway`.
 */
export function createPriceBundleIndex(
  bundle: PriceBundle,
): ReadonlyMap<string, ModelPricingEntry> {
  const index = new Map<string, ModelPricingEntry>();
  for (const entry of bundle.models) {
    index.set(formatModelPairKey(entry.canonical_model_slug, entry.provider_slug), entry);
  }
  return index;
}

/**
 * Looks up a `(canonical_model_slug, provider_slug)` entry in a `PriceBundle` or prebuilt index.
 */
export function lookupModelPricing(
  bundleOrIndex: PriceBundle | ReadonlyMap<string, ModelPricingEntry>,
  canonicalModelSlug: string,
  providerSlug: string,
): ModelPricingEntry | undefined {
  if (bundleOrIndex instanceof Map) {
    return bundleOrIndex.get(formatModelPairKey(canonicalModelSlug, providerSlug));
  }
  const bundle = bundleOrIndex as PriceBundle;
  for (const entry of bundle.models) {
    if (
      entry.canonical_model_slug === canonicalModelSlug &&
      entry.provider_slug === providerSlug
    ) {
      return entry;
    }
  }
  return undefined;
}

/**
 * Strict lookup that throws a descriptive `RangeError` if the `(model, provider)` pair is absent.
 */
export function requireModelPricing(
  bundleOrIndex: PriceBundle | ReadonlyMap<string, ModelPricingEntry>,
  canonicalModelSlug: string,
  providerSlug: string,
): ModelPricingEntry {
  const found = lookupModelPricing(bundleOrIndex, canonicalModelSlug, providerSlug);
  if (!found) {
    throw new RangeError(
      `Model pricing not found for (${canonicalModelSlug}, ${providerSlug})`,
    );
  }
  return found;
}
