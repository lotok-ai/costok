/**
 * Offline buyer receipt verification engine (`CON-02-01-02` Aha verification drawer & CLI).
 */

import { parseNonNegativeBigInt } from "./bigint-math.js";
import { calculateUsageBreakdown, estimateE2FallbackBreakdown } from "./billing.js";
import { lookupModelPricing, validatePriceBundle } from "./bundle.js";
import { computePriceBundleSha256, isValidSha256Hex } from "./hash.js";
import { computeCumulativeFloorDelta } from "./settlement.js";
import type {
  E2FallbackBreakdown,
  PriceBundle,
  ReceiptPayload,
  ReceiptVerificationResult,
  UsageBillingBreakdown,
} from "./types.js";

export interface VerifyReceiptOptions {
  /** Optional externally pinned SHA-256 hash (e.g. from `--hash <sha256>` or public R2 URL). */
  readonly expectedHash?: string;
}

/**
 * Independently verifies a lotok receipt JSON against a versioned `PriceBundle` and optional
 * pinned SHA-256 hash. Returns a structured report with exact BigInt recomputed totals.
 */
export async function verifyReceipt(
  receipt: ReceiptPayload,
  bundle: PriceBundle,
  options?: VerifyReceiptOptions,
): Promise<ReceiptVerificationResult> {
  const errors: string[] = [];

  validatePriceBundle(bundle);
  const computedHash = await computePriceBundleSha256(bundle);

  const receiptHash = (receipt.price_hash ?? "").trim().toLowerCase();
  let priceHashVerified = true;

  if (!isValidSha256Hex(receiptHash)) {
    priceHashVerified = false;
    errors.push(`Receipt price_hash is not a valid 64-char hex SHA-256: "${receipt.price_hash}"`);
  } else if (receiptHash !== computedHash) {
    priceHashVerified = false;
    errors.push(
      `Price bundle SHA-256 mismatch: bundle=${computedHash} vs receipt=${receiptHash}`,
    );
  }

  if (options?.expectedHash !== undefined) {
    const pinned = options.expectedHash.trim().toLowerCase();
    if (!isValidSha256Hex(pinned)) {
      priceHashVerified = false;
      errors.push(`Provided expectedHash is not a valid 64-char hex SHA-256: "${options.expectedHash}"`);
    } else if (pinned !== computedHash) {
      priceHashVerified = false;
      errors.push(`Pinned --hash mismatch: bundle=${computedHash} vs expected=${pinned}`);
    }
  }

  const pricing = lookupModelPricing(
    bundle,
    receipt.canonical_model_slug,
    receipt.provider_slug,
  );
  if (!pricing) {
    errors.push(
      `Model (${receipt.canonical_model_slug}, ${receipt.provider_slug}) not found in price bundle "${bundle.bundle_id}"`,
    );
  }

  let reportedMicroCredits: bigint | null = null;
  try {
    reportedMicroCredits = parseNonNegativeBigInt(
      receipt.actual_micro_credits,
      "receipt.actual_micro_credits",
    );
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  let expectedMicroCredits: bigint | null = null;
  let breakdown: UsageBillingBreakdown | null = null;
  let e2Breakdown: E2FallbackBreakdown | null = null;
  const isEstimated = receipt.estimated === true;

  if (pricing) {
    if (isEstimated && receipt.e2_fallback) {
      try {
        e2Breakdown = estimateE2FallbackBreakdown(
          {
            textBytes: receipt.e2_fallback.text_bytes,
            mediaBase64Bytes: receipt.e2_fallback.media_base64_bytes ?? 0n,
          },
          receipt.e2_fallback.output_bytes,
          pricing,
        );
        expectedMicroCredits = e2Breakdown.total_micro_credits;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else if (receipt.usage) {
      try {
        breakdown = calculateUsageBreakdown(receipt.usage, pricing);
        expectedMicroCredits = breakdown.total_micro_credits;
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    } else {
      errors.push(
        "Receipt must include either `usage` (exact settlement) or `estimated: true` with `e2_fallback`",
      );
    }
  }

  let deltaMicroCredits: bigint | null = null;
  if (expectedMicroCredits !== null && reportedMicroCredits !== null) {
    deltaMicroCredits = reportedMicroCredits - expectedMicroCredits;
    if (deltaMicroCredits !== 0n) {
      errors.push(
        `actual_micro_credits mismatch: reported=${reportedMicroCredits.toString(10)} vs expected=${expectedMicroCredits.toString(10)} (delta=${deltaMicroCredits.toString(10)})`,
      );
    }
  }

  if (receipt.escrow_checks !== undefined) {
    for (let i = 0; i < receipt.escrow_checks.length; i += 1) {
      const check = receipt.escrow_checks[i];
      if (!check) continue;
      try {
        const expectedDelta = computeCumulativeFloorDelta(
          check.total_pool_micro_usd,
          check.new_used_micro_credits,
          check.lot_size_micro_credits,
          check.already_released_micro_usd,
        );
        const reportedDelta = parseNonNegativeBigInt(
          check.released_delta_micro_usd,
          `escrow_checks[${String(i)}].released_delta_micro_usd`,
        );
        if (expectedDelta !== reportedDelta) {
          errors.push(
            `escrow_checks[${String(i)}] cumulative floor delta mismatch: reported=${reportedDelta.toString(10)} vs expected=${expectedDelta.toString(10)}`,
          );
        }
      } catch (err) {
        errors.push(
          `escrow_checks[${String(i)}]: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    price_hash_verified: priceHashVerified,
    computed_price_hash: computedHash,
    receipt_price_hash: receiptHash,
    canonical_model_slug: receipt.canonical_model_slug,
    provider_slug: receipt.provider_slug,
    estimated: isEstimated,
    expected_micro_credits: expectedMicroCredits,
    reported_micro_credits: reportedMicroCredits,
    delta_micro_credits: deltaMicroCredits,
    breakdown,
    e2_breakdown: e2Breakdown,
    errors,
  };
}
