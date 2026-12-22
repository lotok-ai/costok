/**
 * `@lotok-ai/costok` — Pure-BigInt micro-USD LLM billing engine and versioned
 * official price table SSOT.
 *
 * 100% Web Standard runtime-agnostic (Cloudflare Workers, Node.js LTS, Bun, Deno).
 * Zero runtime third-party dependencies. Zero floating-point arithmetic.
 */

export {
  ALPHA_PROVIDER_SLUGS,
  type AlphaProviderSlug,
  type E2FallbackBreakdown,
  type InputByteStats,
  type IntegerInput,
  type LatestPriceIndex,
  type MicroUsdDecimalString,
  type ModelPricingEntry,
  type PriceBundle,
  type PriceChangeOverride,
  type PrimaryEscrowPools,
  type PrimaryEscrowReleaseDelta,
  type ReceiptEscrowCheck,
  type ReceiptPayload,
  type ReceiptVerificationResult,
  type UsageBillingBreakdown,
  type UsageTokens,
} from "./types.js";

export {
  BPS_SCALE,
  MAX_SAFE_SQLITE_INTEGER_BIGINT,
  MICRO_USD_PER_USD,
  TOKENS_PER_MTOK,
  absDiffBigInt,
  ceilDiv,
  floorDiv,
  formatMicroUsdString,
  maxBigInt,
  minBigInt,
  mulDivCeil,
  mulDivFloor,
  parseMicroUsdString,
  parseNonNegativeBigInt,
  parsePositiveBigInt,
} from "./bigint-math.js";

export { canonicalizeJson, type CanonicalizeJsonOptions } from "./canonical-json.js";

export {
  bytesToLowerHex,
  computePriceBundleSha256,
  isValidSha256Hex,
  sha256HexFromBytes,
  sha256HexFromString,
  verifyPriceBundleSha256,
} from "./hash.js";

export {
  PriceBundleValidationError,
  checkPriceBundle,
  compareModelOrder,
  createPriceBundleIndex,
  formatModelPairKey,
  lookupModelPricing,
  requireModelPricing,
  validatePriceBundle,
  type PriceBundleCheckResult,
  type ValidatePriceBundleOptions,
} from "./bundle.js";

export {
  DEFAULT_MEDIA_BASE64_MAX_TOKENS,
  DEFAULT_PRE_FREEZE_SAFETY_MARGIN_BPS,
  MEDIA_BASE64_BYTES_PER_TOKEN,
  MIN_PRE_FREEZE_PAYLOAD_BYTES_PER_TOKEN,
  OUTPUT_BYTES_PER_TOKEN,
  TEXT_BYTES_PER_TOKEN,
  calculateUsageBreakdown,
  calculateUsageMicroCredits,
  computeMinPreFreezeFloorMicroCredits,
  estimateE2FallbackBreakdown,
  estimateE2FallbackMicroCredits,
  estimateInputTokensZeroVocab,
  estimatePreFreezeMaxMicroCredits,
} from "./billing.js";

export { computeCumulativeFloorDelta, settlePrimaryEscrowStep } from "./settlement.js";

export { verifyReceipt, type VerifyReceiptOptions } from "./verify.js";

export { BUNDLED_ALPHA_PRICE_BUNDLE, BUNDLED_ALPHA_PRICE_HASH } from "./bundled-snapshot.js";
