/**
 * Core TypeScript contracts for `@lotok-ai/costok`.
 *
 * All monetary amounts and unit prices are exact integer micro-USD (`1 USD = 1_000_000 micro_usd`).
 * Wire/JSON serialization uses canonical decimal integer strings to guarantee zero float drift
 * across JavaScript, Cloudflare Workers, SQLite/DO, and external verification tools.
 */

export const ALPHA_PROVIDER_SLUGS = [
  "anthropic",
  "deepseek",
  "glm",
  "kimi",
  "minimax",
  "openai",
] as const;

export type AlphaProviderSlug = (typeof ALPHA_PROVIDER_SLUGS)[number];

/** Canonical decimal integer string representing an exact integer micro-USD amount (`^[0-9]+$`). */
export type MicroUsdDecimalString = string;

/** Input accepted by integer-only BigInt parsers (strictly rejecting non-integer floats). */
export type IntegerInput = bigint | number | string;

/**
 * Explicit override annotation required by CI anti-poisoning validation whenever a
 * model price changes by more than 50% compared to the immediately preceding snapshot.
 */
export interface PriceChangeOverride {
  readonly reason: string;
  readonly approved_by: string;
  readonly source_url: string;
}

/**
 * Single `(canonical_model_slug, provider_slug)` official pricing and model-metadata record.
 * Every rate is denominated in exact integer `micro_usd` per 1,000,000 tokens (`MTok`).
 */
export interface ModelPricingEntry {
  readonly canonical_model_slug: string;
  readonly provider_slug: string;
  readonly input_micro_usd_per_mtok: MicroUsdDecimalString;
  readonly output_micro_usd_per_mtok: MicroUsdDecimalString;
  readonly cache_read_micro_usd_per_mtok: MicroUsdDecimalString;
  readonly cache_write_5m_micro_usd_per_mtok?: MicroUsdDecimalString;
  readonly context_window_tokens: number;
  readonly max_output_tokens: number;
  readonly reasoning_included_in_output: boolean;
  readonly e2_fallback_multiplier_bps: number;
  readonly effective_from_iso: string;
  readonly source_url: string;
  readonly price_change_override?: PriceChangeOverride;
}

/**
 * Versioned immutable official price table snapshot (Git SSOT).
 * `sha256` is intentionally excluded from the bundle object itself so
 * `computePriceBundleSha256(bundle)` has zero self-referential circularity.
 */
export interface PriceBundle {
  readonly schema_version: string;
  readonly bundle_id: string;
  readonly engine_version: string;
  readonly effective_from_iso: string;
  readonly currency: "USD";
  readonly unit: "micro_usd_per_mtok";
  readonly models: readonly ModelPricingEntry[];
}

/**
 * Pointer index published as `data/latest.json` and `https://prices.lotok.ai/v1/latest.json`.
 */
export interface LatestPriceIndex {
  readonly schema_version: string;
  readonly snapshot_id: string;
  readonly bundle_id: string;
  readonly engine_version: string;
  readonly snapshot_path: string;
  readonly sha256: string;
  readonly effective_from_iso: string;
  readonly updated_at: string;
  readonly model_count: number;
  readonly providers: readonly string[];
  readonly public_urls: {
    readonly by_hash: string;
    readonly latest: string;
  };
}

/**
 * Normalized token usage counts for exact BigInt micro-credit calculation.
 */
export interface UsageTokens {
  /**
   * Uncached input tokens billed at `input_micro_usd_per_mtok`
   * (or total input tokens when `input_tokens_include_cached === true`).
   */
  readonly input_tokens: IntegerInput;
  /** Output tokens billed at `output_micro_usd_per_mtok`. */
  readonly output_tokens: IntegerInput;
  /**
   * Optional reasoning / thinking tokens.
   * - If `pricing.reasoning_included_in_output === true`, NOT added on top of `output_tokens`
   *   (clamped via `max(output_tokens, reasoning_tokens)` to guard against malformed reports).
   * - If `pricing.reasoning_included_in_output === false`, added to `output_tokens`.
   */
  readonly reasoning_tokens?: IntegerInput;
  /** Prompt cache read tokens billed at `cache_read_micro_usd_per_mtok`. */
  readonly cache_read_input_tokens?: IntegerInput;
  /** 5-minute TTL prompt cache write tokens billed at `cache_write_5m_micro_usd_per_mtok`. */
  readonly cache_creation_input_tokens?: IntegerInput;
  /**
   * Set to `true` when passing raw OpenAI-style `prompt_tokens` that already include
   * `cache_read_input_tokens` (and/or `cache_creation_input_tokens`).
   * Defaults to `false` (disjoint buckets, matching Anthropic & normalized `portok` usage).
   */
  readonly input_tokens_include_cached?: boolean;
}

/**
 * Itemized pure-BigInt billing breakdown returned by `calculateUsageBreakdown`.
 */
export interface UsageBillingBreakdown {
  readonly billable_input_tokens: bigint;
  readonly billable_output_tokens: bigint;
  readonly cache_read_input_tokens: bigint;
  readonly cache_creation_input_tokens: bigint;
  readonly input_numerator: bigint;
  readonly output_numerator: bigint;
  readonly cache_read_numerator: bigint;
  readonly cache_write_5m_numerator: bigint;
  readonly total_numerator: bigint;
  readonly total_micro_credits: bigint;
}

/**
 * Zero-vocab content-category byte statistics collected in a single streaming pass
 * by `portok`'s `StreamingCanonicalizer`.
 */
export interface InputByteStats {
  readonly textBytes: IntegerInput;
  readonly mediaBase64Bytes?: IntegerInput;
  /**
   * Optional verified total canonicalized payload byte size.
   * When supplied, `estimatePreFreezeMaxMicroCredits` guarantees its result is never below
   * `computeMinPreFreezeFloorMicroCredits(totalPayloadBytes, pricing)`.
   */
  readonly totalPayloadBytes?: IntegerInput;
}

export interface E2FallbackBreakdown {
  readonly estimated_input_tokens: bigint;
  readonly estimated_output_tokens: bigint;
  readonly multiplier_bps: bigint;
  readonly total_micro_credits: bigint;
}

/**
 * Alpha primary single-hop escrow sub-pools on a Lot (`architecture.md` ADR-3 §2).
 */
export interface PrimaryEscrowPools {
  readonly principalMicroUsd: bigint;
  readonly feeBuyerMicroUsd: bigint;
  readonly feeSellerMicroUsd: bigint;
}

export interface PrimaryEscrowReleaseDelta {
  readonly deltaPrincipalMicroUsd: bigint;
  readonly deltaFeeBuyerMicroUsd: bigint;
  readonly deltaFeeSellerMicroUsd: bigint;
  readonly totalReleasedDeltaMicroUsd: bigint;
  readonly nextReleased: PrimaryEscrowPools;
}

/**
 * Optional escrow settlement audit section attached to a buyer receipt (`CON-02-01-02`).
 */
export interface ReceiptEscrowCheck {
  readonly lot_size_micro_credits: MicroUsdDecimalString;
  readonly new_used_micro_credits: MicroUsdDecimalString;
  readonly total_pool_micro_usd: MicroUsdDecimalString;
  readonly already_released_micro_usd: MicroUsdDecimalString;
  readonly released_delta_micro_usd: MicroUsdDecimalString;
}

/**
 * Buyer-verifiable receipt JSON (`R2_RECEIPTS` / `CON-02-01-02` Aha verification drawer).
 */
export interface ReceiptPayload {
  readonly request_id?: string;
  readonly canonical_model_slug: string;
  readonly provider_slug: string;
  readonly price_hash: string;
  readonly actual_micro_credits: MicroUsdDecimalString;
  readonly estimated?: boolean;
  readonly usage?: UsageTokens;
  readonly e2_fallback?: {
    readonly text_bytes: IntegerInput;
    readonly media_base64_bytes?: IntegerInput;
    readonly output_bytes: IntegerInput;
  };
  readonly escrow_checks?: readonly ReceiptEscrowCheck[];
}

export interface ReceiptVerificationResult {
  readonly ok: boolean;
  readonly price_hash_verified: boolean;
  readonly computed_price_hash: string;
  readonly receipt_price_hash: string;
  readonly canonical_model_slug: string;
  readonly provider_slug: string;
  readonly estimated: boolean;
  readonly expected_micro_credits: bigint | null;
  readonly reported_micro_credits: bigint | null;
  readonly delta_micro_credits: bigint | null;
  readonly breakdown: UsageBillingBreakdown | null;
  readonly e2_breakdown: E2FallbackBreakdown | null;
  readonly errors: readonly string[];
}
