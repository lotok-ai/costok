/**
 * Authoritative pure-BigInt micro-USD LLM billing, pre-freeze upper-bound, P1-9 payload floor,
 * and zero-vocab E2 fallback estimation engine (`architecture.md` ADR-3 §4).
 *
 * ZERO floating-point arithmetic anywhere in this file.
 */

import {
  BPS_SCALE,
  TOKENS_PER_MTOK,
  ceilDiv,
  maxBigInt,
  minBigInt,
  parseNonNegativeBigInt,
  parsePositiveBigInt,
} from "./bigint-math.js";
import type {
  E2FallbackBreakdown,
  InputByteStats,
  IntegerInput,
  ModelPricingEntry,
  UsageBillingBreakdown,
  UsageTokens,
} from "./types.js";

/** Default pre-freeze safety margin: 110.00% (`11_000n / 10_000n` = 1.10x). */
export const DEFAULT_PRE_FREEZE_SAFETY_MARGIN_BPS = 11_000n;

/** Conservative zero-vocab text bytes per token (`ceil(textBytes / 3)`). */
export const TEXT_BYTES_PER_TOKEN = 3n;

/** Conservative zero-vocab Base64 media bytes per token (`ceil(mediaBase64Bytes / 1024)`). */
export const MEDIA_BASE64_BYTES_PER_TOKEN = 1_024n;

/**
 * Cap on Base64 media token estimate prior to context-window capping so 100 MB inline
 * multi-image payloads do not wildly overestimate pre-freeze credits.
 */
export const DEFAULT_MEDIA_BASE64_MAX_TOKENS = 16_384n;

/** Conservative zero-vocab output bytes per token for E2 fallback (`ceil(outputBytes / 3)`). */
export const OUTPUT_BYTES_PER_TOKEN = 3n;

/**
 * Conservative lower-bound bytes-per-token divisor for P1-9 independent payload floor in `lotok-core`.
 * Guaranteed to remain `<=` `estimatePreFreezeMaxMicroCredits` across text and Base64 media payloads.
 */
export const MIN_PRE_FREEZE_PAYLOAD_BYTES_PER_TOKEN = 2_048n;

/**
 * Zero-vocab deterministic input token estimator shared by pre-freeze and E2 fallback:
 *
 *   estTextTokens   = ceil(textBytes / 3)
 *   estMediaTokens  = min(ceil(mediaBase64Bytes / 1024), 16_384)
 *   estInputTokens  = min(estTextTokens + estMediaTokens, pricing.context_window_tokens)
 */
export function estimateInputTokensZeroVocab(
  inputStats: InputByteStats,
  pricing: ModelPricingEntry,
): bigint {
  const textBytes = parseNonNegativeBigInt(inputStats.textBytes, "inputStats.textBytes");
  const mediaBytes = parseNonNegativeBigInt(
    inputStats.mediaBase64Bytes ?? 0n,
    "inputStats.mediaBase64Bytes",
  );
  const contextWindow = parsePositiveBigInt(
    pricing.context_window_tokens,
    "pricing.context_window_tokens",
  );

  const estTextTokens = ceilDiv(textBytes, TEXT_BYTES_PER_TOKEN);
  const rawMediaTokens = ceilDiv(mediaBytes, MEDIA_BASE64_BYTES_PER_TOKEN);
  const cappedMediaTokens = minBigInt(rawMediaTokens, DEFAULT_MEDIA_BASE64_MAX_TOKENS);
  return minBigInt(estTextTokens + cappedMediaTokens, contextWindow);
}

/**
 * Exact pure-BigInt itemized billing breakdown for a single LLM inference call.
 *
 * Numerator units are `micro_usd * 1_000_000`; final `total_micro_credits` is rounded UP
 * (`ceil(total_numerator / 1_000_000)`) so any non-zero billable usage charges at least `1n`
 * micro-USD with at most `< 1` micro-USD total rounding overhead per request.
 */
export function calculateUsageBreakdown(
  usage: UsageTokens,
  pricing: ModelPricingEntry,
): UsageBillingBreakdown {
  const rawInputTokens = parseNonNegativeBigInt(usage.input_tokens, "usage.input_tokens");
  const rawOutputTokens = parseNonNegativeBigInt(usage.output_tokens, "usage.output_tokens");
  const reasoningTokens = parseNonNegativeBigInt(
    usage.reasoning_tokens ?? 0n,
    "usage.reasoning_tokens",
  );
  const cacheReadTokens = parseNonNegativeBigInt(
    usage.cache_read_input_tokens ?? 0n,
    "usage.cache_read_input_tokens",
  );
  const cacheWrite5mTokens = parseNonNegativeBigInt(
    usage.cache_creation_input_tokens ?? 0n,
    "usage.cache_creation_input_tokens",
  );

  const inputRate = parsePositiveBigInt(
    pricing.input_micro_usd_per_mtok,
    "pricing.input_micro_usd_per_mtok",
  );
  const outputRate = parsePositiveBigInt(
    pricing.output_micro_usd_per_mtok,
    "pricing.output_micro_usd_per_mtok",
  );
  const cacheReadRate = parseNonNegativeBigInt(
    pricing.cache_read_micro_usd_per_mtok,
    "pricing.cache_read_micro_usd_per_mtok",
  );
  const cacheWrite5mRate = parseNonNegativeBigInt(
    pricing.cache_write_5m_micro_usd_per_mtok ?? "0",
    "pricing.cache_write_5m_micro_usd_per_mtok",
  );

  let billableInputTokens: bigint;
  if (usage.input_tokens_include_cached === true) {
    const cachedTotal = cacheReadTokens + cacheWrite5mTokens;
    billableInputTokens = rawInputTokens > cachedTotal ? rawInputTokens - cachedTotal : 0n;
  } else {
    billableInputTokens = rawInputTokens;
  }

  const billableOutputTokens = pricing.reasoning_included_in_output
    ? maxBigInt(rawOutputTokens, reasoningTokens)
    : rawOutputTokens + reasoningTokens;

  const inputNumerator = billableInputTokens * inputRate;
  const outputNumerator = billableOutputTokens * outputRate;
  const cacheReadNumerator = cacheReadTokens * cacheReadRate;
  const cacheWrite5mNumerator = cacheWrite5mTokens * cacheWrite5mRate;
  const totalNumerator =
    inputNumerator + outputNumerator + cacheReadNumerator + cacheWrite5mNumerator;
  const totalMicroCredits = ceilDiv(totalNumerator, TOKENS_PER_MTOK);

  return {
    billable_input_tokens: billableInputTokens,
    billable_output_tokens: billableOutputTokens,
    cache_read_input_tokens: cacheReadTokens,
    cache_creation_input_tokens: cacheWrite5mTokens,
    input_numerator: inputNumerator,
    output_numerator: outputNumerator,
    cache_read_numerator: cacheReadNumerator,
    cache_write_5m_numerator: cacheWrite5mNumerator,
    total_numerator: totalNumerator,
    total_micro_credits: totalMicroCredits,
  };
}

/**
 * Exact pure-BigInt usage billing in micro-USD (`1 USD = 1_000_000 micro_usd`).
 */
export function calculateUsageMicroCredits(
  usage: UsageTokens,
  pricing: ModelPricingEntry,
): bigint {
  return calculateUsageBreakdown(usage, pricing).total_micro_credits;
}

/**
 * Model-price-aware P1-9 independent minimum pre-freeze floor for `lotok-core`.
 *
 * Computed strictly from `lotok-core`-verified payload byte size (never gateway self-reported
 * numbers) and the canonical model's `input_micro_usd_per_mtok`.
 *
 *   conservativeTokens = max(1, min(floor(verifiedPayloadBytes / 2048), 16_384, context_window_tokens))
 *   minFloor           = ceil((conservativeTokens * input_micro_usd_per_mtok) / 1_000_000)
 *
 * Returns `0n` only when `verifiedPayloadBytes === 0n`.
 */
export function computeMinPreFreezeFloorMicroCredits(
  verifiedPayloadBytes: IntegerInput,
  pricing: ModelPricingEntry,
): bigint {
  const payloadBytes = parseNonNegativeBigInt(verifiedPayloadBytes, "verifiedPayloadBytes");
  if (payloadBytes === 0n) {
    return 0n;
  }

  const inputRate = parsePositiveBigInt(
    pricing.input_micro_usd_per_mtok,
    "pricing.input_micro_usd_per_mtok",
  );
  const contextWindow = parsePositiveBigInt(
    pricing.context_window_tokens,
    "pricing.context_window_tokens",
  );

  const tokenCap = minBigInt(DEFAULT_MEDIA_BASE64_MAX_TOKENS, contextWindow);
  const byteDerivedTokens = payloadBytes / MIN_PRE_FREEZE_PAYLOAD_BYTES_PER_TOKEN;
  const conservativeTokens = maxBigInt(1n, minBigInt(byteDerivedTokens, tokenCap));
  return ceilDiv(conservativeTokens * inputRate, TOKENS_PER_MTOK);
}

/**
 * Authoritative ADR-3 §4 pre-freeze upper-bound formula (pure BigInt):
 *
 *   maxMicroCredits = ceil(
 *     (estInputTokens * inputUnitPrice + effectiveMaxOutputTokens * outputUnitPrice)
 *     * safetyMarginBps
 *     / (1_000_000 * 10_000)
 *   )
 *
 * - `estInputTokens` counts text & Base64 media separately and caps at `pricing.context_window_tokens`.
 * - `effectiveMaxOutputTokens` defaults to `pricing.max_output_tokens` when omitted, and is capped
 *   at `pricing.max_output_tokens` when explicitly provided (upstream never generates beyond model max).
 * - `safetyMarginBps` defaults to `11_000n` (1.10x) and must be `>= 10_000n` (1.00x).
 */
export function estimatePreFreezeMaxMicroCredits(
  inputStats: InputByteStats,
  pricing: ModelPricingEntry,
  requestedMaxOutputTokens?: IntegerInput | null,
  safetyMarginBps: IntegerInput = DEFAULT_PRE_FREEZE_SAFETY_MARGIN_BPS,
): bigint {
  const inputRate = parsePositiveBigInt(
    pricing.input_micro_usd_per_mtok,
    "pricing.input_micro_usd_per_mtok",
  );
  const outputRate = parsePositiveBigInt(
    pricing.output_micro_usd_per_mtok,
    "pricing.output_micro_usd_per_mtok",
  );
  const modelMaxOutput = parsePositiveBigInt(
    pricing.max_output_tokens,
    "pricing.max_output_tokens",
  );

  const marginBps = parsePositiveBigInt(safetyMarginBps, "safetyMarginBps");
  if (marginBps < BPS_SCALE) {
    throw new RangeError(
      `safetyMarginBps must be >= ${BPS_SCALE.toString(10)} (1.00x), got ${marginBps.toString(10)}`,
    );
  }

  const estInputTokens = estimateInputTokensZeroVocab(inputStats, pricing);

  let effectiveMaxOutputTokens: bigint;
  if (requestedMaxOutputTokens === undefined || requestedMaxOutputTokens === null) {
    effectiveMaxOutputTokens = modelMaxOutput;
  } else {
    const requested = parseNonNegativeBigInt(
      requestedMaxOutputTokens,
      "requestedMaxOutputTokens",
    );
    effectiveMaxOutputTokens = minBigInt(requested, modelMaxOutput);
  }

  const subtotalNumerator = estInputTokens * inputRate + effectiveMaxOutputTokens * outputRate;
  const withMargin = ceilDiv(subtotalNumerator * marginBps, TOKENS_PER_MTOK * BPS_SCALE);

  if (inputStats.totalPayloadBytes !== undefined) {
    const floor = computeMinPreFreezeFloorMicroCredits(inputStats.totalPayloadBytes, pricing);
    return maxBigInt(withMargin, floor);
  }
  return withMargin;
}

/**
 * Zero-vocab deterministic E2 fallback breakdown for client disconnect or missing upstream `usage`
 * (`architecture.md` ADR-3 §4 E2).
 *
 *   estInputTokens  = estimateInputTokensZeroVocab(inputStats, pricing)
 *   estOutputTokens = min(
 *     ceil((outputBytes * pricing.e2_fallback_multiplier_bps) / (3 * 10_000)),
 *     pricing.max_output_tokens
 *   )
 */
export function estimateE2FallbackBreakdown(
  inputStats: InputByteStats,
  outputBytes: IntegerInput,
  pricing: ModelPricingEntry,
): E2FallbackBreakdown {
  const outBytes = parseNonNegativeBigInt(outputBytes, "outputBytes");
  const multiplierBps = parsePositiveBigInt(
    pricing.e2_fallback_multiplier_bps,
    "pricing.e2_fallback_multiplier_bps",
  );
  if (multiplierBps < BPS_SCALE) {
    throw new RangeError(
      `pricing.e2_fallback_multiplier_bps must be >= ${BPS_SCALE.toString(10)} (got ${multiplierBps.toString(10)})`,
    );
  }
  const modelMaxOutput = parsePositiveBigInt(
    pricing.max_output_tokens,
    "pricing.max_output_tokens",
  );

  const estInputTokens = estimateInputTokensZeroVocab(inputStats, pricing);
  const rawScaledOutputTokens = ceilDiv(
    outBytes * multiplierBps,
    OUTPUT_BYTES_PER_TOKEN * BPS_SCALE,
  );
  const estOutputTokens = minBigInt(rawScaledOutputTokens, modelMaxOutput);

  const totalMicroCredits = calculateUsageMicroCredits(
    {
      input_tokens: estInputTokens,
      output_tokens: estOutputTokens,
    },
    pricing,
  );

  return {
    estimated_input_tokens: estInputTokens,
    estimated_output_tokens: estOutputTokens,
    multiplier_bps: multiplierBps,
    total_micro_credits: totalMicroCredits,
  };
}

/**
 * Zero-vocab deterministic E2 fallback micro-USD estimate for client disconnect / missing `usage`.
 */
export function estimateE2FallbackMicroCredits(
  inputStats: InputByteStats,
  outputBytes: IntegerInput,
  pricing: ModelPricingEntry,
): bigint {
  return estimateE2FallbackBreakdown(inputStats, outputBytes, pricing).total_micro_credits;
}
