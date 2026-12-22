import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  BUNDLED_ALPHA_PRICE_BUNDLE,
  calculateUsageMicroCredits,
  canonicalizeJson,
  computeCumulativeFloorDelta,
  computeMinPreFreezeFloorMicroCredits,
  estimateE2FallbackMicroCredits,
  estimatePreFreezeMaxMicroCredits,
  settlePrimaryEscrowStep,
  type PrimaryEscrowPools,
} from "../src/index.js";

describe("Rule ① Cumulative Floor Delta — T01, T02 (102,040 micro-calls), $10,000+ / 10^20 BigInt", () => {
  it("T01: 20% fulfillment of $100 lot @ 0.50 with 2% bilateral fees releases exact $10.20 / $40.80 remaining", () => {
    const lotSize = 100_000_000n; // $100.00 face value
    const pools: PrimaryEscrowPools = {
      principalMicroUsd: 49_000_000n, // $49.00 (P - f_sell)
      feeBuyerMicroUsd: 1_000_000n, // $1.00
      feeSellerMicroUsd: 1_000_000n, // $1.00
    };
    const zero: PrimaryEscrowPools = {
      principalMicroUsd: 0n,
      feeBuyerMicroUsd: 0n,
      feeSellerMicroUsd: 0n,
    };

    const step = settlePrimaryEscrowStep(pools, zero, 20_000_000n, lotSize);
    expect(step.deltaPrincipalMicroUsd).toBe(9_800_000n); // $9.80 -> SUPPLIER_COOLING
    expect(step.deltaFeeBuyerMicroUsd).toBe(200_000n); // $0.20
    expect(step.deltaFeeSellerMicroUsd).toBe(200_000n); // $0.20
    expect(step.totalReleasedDeltaMicroUsd).toBe(10_200_000n); // $10.20

    const remainingTotal =
      pools.principalMicroUsd -
      step.nextReleased.principalMicroUsd +
      (pools.feeBuyerMicroUsd - step.nextReleased.feeBuyerMicroUsd) +
      (pools.feeSellerMicroUsd - step.nextReleased.feeSellerMicroUsd);
    expect(remainingTotal).toBe(40_800_000n); // $40.80 exact buyer refund on outage
  });

  it("T02: 102,040 micro-calls of $0.000098 eliminate 100% fee evasion with zero drift", () => {
    // $10.00 lot (10,000,000 micro-credits) bought at 0.50 ($5.00 principal, 2% = $0.10 seller fee)
    const lotSize = 10_000_000n;
    const totalPrincipalPool = 4_900_000n;
    const totalSellerFeePool = 100_000n;
    const totalBuyerFeePool = 100_000n;
    const microCallCredits = 98n; // $0.000098 per call
    const numCalls = 102_040; // 102,040 * 98 = 9,999,920 micro-credits

    // Demonstrate why naive per-call floor suffers 100% seller-fee evasion:
    const naivePerCallSellerFee = (totalSellerFeePool * microCallCredits) / lotSize;
    expect(naivePerCallSellerFee).toBe(0n); // 9,800,000 / 10,000,000 = 0 -> $0.00 collected!

    // Rule ① cumulative floor delta collects the FULL seller fee with zero evasion & zero underflow:
    let used = 0n;
    let releasedPrincipal = 0n;
    let releasedSellerFee = 0n;
    let releasedBuyerFee = 0n;

    for (let i = 0; i < numCalls; i += 1) {
      used += microCallCredits;
      const dP = computeCumulativeFloorDelta(totalPrincipalPool, used, lotSize, releasedPrincipal);
      const dS = computeCumulativeFloorDelta(totalSellerFeePool, used, lotSize, releasedSellerFee);
      const dB = computeCumulativeFloorDelta(totalBuyerFeePool, used, lotSize, releasedBuyerFee);
      expect(dP).toBeGreaterThanOrEqual(0n);
      expect(dS).toBeGreaterThanOrEqual(0n);
      expect(dB).toBeGreaterThanOrEqual(0n);
      releasedPrincipal += dP;
      releasedSellerFee += dS;
      releasedBuyerFee += dB;
    }

    expect(used).toBe(9_999_920n);
    // After 102,040 micro-calls, 99,999 / 100,000 micro-USD of seller fee is already collected!
    expect(releasedSellerFee).toBe(99_999n);
    expect(releasedBuyerFee).toBe(99_999n);
    expect(releasedPrincipal).toBe(4_899_960n);

    // Final 80 micro-credits drains the lot to 100% with exact 0.000000 drift!
    used += 80n;
    expect(used).toBe(lotSize);
    releasedPrincipal += computeCumulativeFloorDelta(
      totalPrincipalPool,
      used,
      lotSize,
      releasedPrincipal,
    );
    releasedSellerFee += computeCumulativeFloorDelta(
      totalSellerFeePool,
      used,
      lotSize,
      releasedSellerFee,
    );
    releasedBuyerFee += computeCumulativeFloorDelta(
      totalBuyerFeePool,
      used,
      lotSize,
      releasedBuyerFee,
    );

    expect(releasedPrincipal).toBe(totalPrincipalPool);
    expect(releasedSellerFee).toBe(totalSellerFeePool);
    expect(releasedBuyerFee).toBe(totalBuyerFeePool);
  });

  it("handles $10,000+ / $100,000 lots where T_k * used_new exceeds 10^20 (overflows JS Number and SQLite INT64_MAX)", () => {
    const int64Max = 9_223_372_036_854_775_807n; // ~9.22 * 10^18

    // $10,000 lot (10^10 micro-credits), $6,500 pool (6.5 * 10^9 micro-USD), 50% used
    // Product = 3.25 * 10^19 (> INT64_MAX!)
    const lot10k = 10_000_000_000n;
    const pool10k = 6_500_000_000n;
    const half10k = 5_000_000_000n;
    expect(pool10k * half10k).toBeGreaterThan(int64Max);
    expect(computeCumulativeFloorDelta(pool10k, half10k, lot10k, 0n)).toBe(3_250_000_000n);

    // $100,000 lot (10^11 micro-credits), $50,000 pool (5 * 10^10 micro-USD), used = 77,777,777,777n
    // Product = 3.88888888885 * 10^21 (> 10^21!)
    const lot100k = 100_000_000_000n;
    const pool100k = 50_000_000_000n;
    const used1 = 77_777_777_777n;
    expect(pool100k * used1).toBeGreaterThan(100_000_000_000_000_000_000n); // > 10^20

    const d1 = computeCumulativeFloorDelta(pool100k, used1, lot100k, 0n);
    expect(d1).toBe(38_888_888_888n);

    const d2 = computeCumulativeFloorDelta(pool100k, lot100k, lot100k, d1);
    expect(d1 + d2).toBe(pool100k);
  });

  it("rejects out-of-range cumulative floor arguments (Fail-Closed)", () => {
    expect(() => computeCumulativeFloorDelta(-1n, 10n, 100n, 0n)).toThrow(RangeError);
    expect(() => computeCumulativeFloorDelta(100n, 10n, 0n, 0n)).toThrow(RangeError);
    expect(() => computeCumulativeFloorDelta(100n, 101n, 100n, 0n)).toThrow(RangeError);
    expect(() => computeCumulativeFloorDelta(100n, 50n, 100n, 51n)).toThrow(RangeError);
    expect(() => computeCumulativeFloorDelta(100n, 50n, 100n, 101n)).toThrow(RangeError);
  });
});

describe("fast-check Pure-BigInt Property Invariants", () => {
  it("Property 1: cumulative floor deltas are non-negative, bounded, and sum to exact totalPool across arbitrary partitions", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 1_000_000_000_000n }),
        fc.array(fc.bigInt({ min: 1n, max: 50_000_000_000n }), { minLength: 1, maxLength: 32 }),
        (totalPool, steps) => {
          const lotSize = steps.reduce((acc, s) => acc + s, 0n);
          let cumulativeUsed = 0n;
          let released = 0n;

          for (const step of steps) {
            cumulativeUsed += step;
            const delta = computeCumulativeFloorDelta(
              totalPool,
              cumulativeUsed,
              lotSize,
              released,
            );
            expect(delta).toBeGreaterThanOrEqual(0n);
            released += delta;
            expect(released).toBeLessThanOrEqual(totalPool);
          }

          expect(cumulativeUsed).toBe(lotSize);
          expect(released).toBe(totalPool);
        },
      ),
      { numRuns: 250 },
    );
  });

  it("Property 2: calculateUsageMicroCredits is monotonic and charges >= 1n for any non-zero positive-rate token usage", () => {
    const modelArb = fc.constantFrom(...BUNDLED_ALPHA_PRICE_BUNDLE.models);
    fc.assert(
      fc.property(
        modelArb,
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        fc.bigInt({ min: 0n, max: 2_000_000n }),
        fc.bigInt({ min: 1n, max: 100_000n }),
        (pricing, input, output, cacheRead, cacheWrite, extra) => {
          const base = calculateUsageMicroCredits(
            {
              input_tokens: input,
              output_tokens: output,
              cache_read_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite,
            },
            pricing,
          );
          const withExtraInput = calculateUsageMicroCredits(
            {
              input_tokens: input + extra,
              output_tokens: output,
              cache_read_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite,
            },
            pricing,
          );
          const withExtraOutput = calculateUsageMicroCredits(
            {
              input_tokens: input,
              output_tokens: output + extra,
              cache_read_input_tokens: cacheRead,
              cache_creation_input_tokens: cacheWrite,
            },
            pricing,
          );

          expect(withExtraInput).toBeGreaterThanOrEqual(base);
          expect(withExtraOutput).toBeGreaterThanOrEqual(base);
          if (input > 0n || output > 0n) {
            expect(base).toBeGreaterThanOrEqual(1n);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("Property 3: pre-freeze max is bounded by context_window + max_output and always >= P1-9 payload floor", () => {
    const modelArb = fc.constantFrom(...BUNDLED_ALPHA_PRICE_BUNDLE.models);
    fc.assert(
      fc.property(
        modelArb,
        fc.bigInt({ min: 0n, max: 200_000_000n }), // up to 200 MB text
        fc.bigInt({ min: 0n, max: 200_000_000n }), // up to 200 MB Base64 media
        fc.option(fc.bigInt({ min: 1n, max: 500_000n }), { nil: undefined }),
        fc.bigInt({ min: 10_000n, max: 20_000n }),
        (pricing, textBytes, mediaBytes, reqMaxOut, marginBps) => {
          // Realistic canonicalized JSON payload size (text + media + JSON structure overhead)
          const totalPayloadBytes = textBytes + mediaBytes + 128n;

          const preFreeze = estimatePreFreezeMaxMicroCredits(
            { textBytes, mediaBase64Bytes: mediaBytes, totalPayloadBytes },
            pricing,
            reqMaxOut,
            marginBps,
          );
          const floor = computeMinPreFreezeFloorMicroCredits(totalPayloadBytes, pricing);

          expect(preFreeze).toBeGreaterThanOrEqual(floor);

          // Upper bound determined strictly by model context_window_tokens & max_output_tokens
          const maxPossibleSubtotal =
            BigInt(pricing.context_window_tokens) * BigInt(pricing.input_micro_usd_per_mtok) +
            BigInt(pricing.max_output_tokens) * BigInt(pricing.output_micro_usd_per_mtok);
          const maxPossible = (maxPossibleSubtotal * marginBps + 9_999_999_999n) / 10_000_000_000n;
          expect(preFreeze).toBeLessThanOrEqual(maxPossible);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("Property 4: E2 fallback is monotonic in outputBytes and bounded by model max_output_tokens", () => {
    const modelArb = fc.constantFrom(...BUNDLED_ALPHA_PRICE_BUNDLE.models);
    fc.assert(
      fc.property(
        modelArb,
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 1_000_000n }),
        (pricing, textBytes, outA, deltaOut) => {
          const a = estimateE2FallbackMicroCredits({ textBytes }, outA, pricing);
          const b = estimateE2FallbackMicroCredits({ textBytes }, outA + deltaOut, pricing);
          expect(b).toBeGreaterThanOrEqual(a);

          const absoluteCap = calculateUsageMicroCredits(
            {
              input_tokens: BigInt(pricing.context_window_tokens),
              output_tokens: BigInt(pricing.max_output_tokens),
            },
            pricing,
          );
          expect(b).toBeLessThanOrEqual(absoluteCap);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("Property 5: canonicalizeJson is invariant to object key insertion order", () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 16 }),
          fc.oneof(
            fc.integer({ min: -1_000_000, max: 1_000_000 }),
            fc.string({ maxLength: 24 }),
            fc.boolean(),
            fc.constant(null),
          ),
          { minKeys: 1, maxKeys: 12 },
        ),
        (obj) => {
          const entries = Object.entries(obj);
          const reversed = Object.fromEntries([...entries].reverse());
          expect(canonicalizeJson(obj)).toBe(canonicalizeJson(reversed));
        },
      ),
      { numRuns: 150 },
    );
  });
});
