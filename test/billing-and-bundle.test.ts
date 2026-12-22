import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALPHA_PROVIDER_SLUGS,
  BUNDLED_ALPHA_PRICE_BUNDLE,
  BUNDLED_ALPHA_PRICE_HASH,
  PriceBundleValidationError,
  calculateUsageBreakdown,
  calculateUsageMicroCredits,
  canonicalizeJson,
  checkPriceBundle,
  computeMinPreFreezeFloorMicroCredits,
  computePriceBundleSha256,
  createPriceBundleIndex,
  estimateE2FallbackBreakdown,
  estimateE2FallbackMicroCredits,
  estimatePreFreezeMaxMicroCredits,
  lookupModelPricing,
  requireModelPricing,
  validatePriceBundle,
  verifyPriceBundleSha256,
  type ModelPricingEntry,
  type PriceBundle,
} from "../src/index.js";

const REPO_ROOT = new URL("..", import.meta.url).pathname;

const EXPECTED_22_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["gpt-4o", "openai"],
  ["gpt-4o-mini", "openai"],
  ["gpt-4.1", "openai"],
  ["gpt-4.1-mini", "openai"],
  ["o3", "openai"],
  ["o4-mini", "openai"],
  ["gpt-5", "openai"],
  ["gpt-5-mini", "openai"],
  ["claude-sonnet-4-5", "anthropic"],
  ["claude-opus-4-1", "anthropic"],
  ["claude-sonnet-4", "anthropic"],
  ["claude-haiku-3-5", "anthropic"],
  ["deepseek-chat", "deepseek"],
  ["deepseek-reasoner", "deepseek"],
  ["deepseek-v4.1-flash", "deepseek"],
  ["glm-4.5", "glm"],
  ["glm-4.5-air", "glm"],
  ["glm-4.6", "glm"],
  ["kimi-k2", "kimi"],
  ["kimi-k2-thinking", "kimi"],
  ["minimax-m1", "minimax"],
  ["minimax-m2", "minimax"],
];

describe("SSOT Alpha Price Bundle & Canonical JSON SHA-256", () => {
  it("contains all 22 exact canonical (model, provider) pairs across the 6 Alpha native providers", () => {
    expect(BUNDLED_ALPHA_PRICE_BUNDLE.models).toHaveLength(22);

    const providers = new Set(BUNDLED_ALPHA_PRICE_BUNDLE.models.map((m) => m.provider_slug));
    expect([...providers].sort()).toEqual([...ALPHA_PROVIDER_SLUGS].sort());

    const index = createPriceBundleIndex(BUNDLED_ALPHA_PRICE_BUNDLE);
    expect(index.size).toBe(22);

    for (const [model, provider] of EXPECTED_22_PAIRS) {
      const entry = lookupModelPricing(index, model, provider);
      expect(entry, `missing ${model}:${provider}`).toBeDefined();
      expect(entry?.canonical_model_slug).toBe(model);
      expect(entry?.provider_slug).toBe(provider);
      expect(BigInt(entry!.input_micro_usd_per_mtok)).toBeGreaterThan(0n);
      expect(BigInt(entry!.output_micro_usd_per_mtok)).toBeGreaterThan(0n);
      expect(entry!.context_window_tokens).toBeGreaterThanOrEqual(1024);
      expect(entry!.max_output_tokens).toBeGreaterThan(0);
      expect(entry!.max_output_tokens).toBeLessThanOrEqual(entry!.context_window_tokens);
    }
  });

  it("matches data/snapshots/2026-12-22-alpha-v1.json and data/latest.json byte-for-byte", async () => {
    const diskSnapshot = JSON.parse(
      readFileSync(join(REPO_ROOT, "data/snapshots/2026-12-22-alpha-v1.json"), "utf8"),
    ) as PriceBundle;
    const latest = JSON.parse(readFileSync(join(REPO_ROOT, "data/latest.json"), "utf8")) as {
      sha256: string;
      bundle_id: string;
      model_count: number;
    };

    expect(canonicalizeJson(diskSnapshot)).toBe(canonicalizeJson(BUNDLED_ALPHA_PRICE_BUNDLE));

    const computedDiskHash = await computePriceBundleSha256(diskSnapshot);
    const computedBundledHash = await computePriceBundleSha256(BUNDLED_ALPHA_PRICE_BUNDLE);
    expect(computedDiskHash).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(computedBundledHash).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(latest.sha256).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(latest.bundle_id).toBe(BUNDLED_ALPHA_PRICE_BUNDLE.bundle_id);
    expect(latest.model_count).toBe(22);
    expect(await verifyPriceBundleSha256(BUNDLED_ALPHA_PRICE_BUNDLE, BUNDLED_ALPHA_PRICE_HASH)).toBe(
      true,
    );
    expect(
      await verifyPriceBundleSha256(
        BUNDLED_ALPHA_PRICE_BUNDLE,
        "0".repeat(64),
      ),
    ).toBe(false);
  });

  it("canonicalizeJson sorts keys recursively, normalizes -0, and rejects floats/cycles/BigInt", () => {
    const a = { z: 1, a: { d: 4, b: [3, { y: "hi", x: -0 }] } };
    const b = { a: { b: [3, { x: 0, y: "hi" }], d: 4 }, z: 1 };
    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
    expect(canonicalizeJson(a)).toBe('{"a":{"b":[3,{"x":0,"y":"hi"}],"d":4},"z":1}');

    expect(() => canonicalizeJson({ price: 2.5 })).toThrow(TypeError);
    expect(() => canonicalizeJson({ n: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalizeJson({ n: Number.POSITIVE_INFINITY })).toThrow(TypeError);
    expect(() => canonicalizeJson({ bi: 10n })).toThrow(TypeError);

    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(() => canonicalizeJson(cyclic)).toThrow(TypeError);
  });

  it("validatePriceBundle passes valid bundles and fails closed on schema violations", () => {
    expect(() =>
      validatePriceBundle(BUNDLED_ALPHA_PRICE_BUNDLE, { requireSortedModels: true }),
    ).not.toThrow();

    // Duplicate pair rejected
    const dup: PriceBundle = {
      ...BUNDLED_ALPHA_PRICE_BUNDLE,
      models: [BUNDLED_ALPHA_PRICE_BUNDLE.models[0]!, BUNDLED_ALPHA_PRICE_BUNDLE.models[0]!],
    };
    const dupRes = checkPriceBundle(dup);
    expect(dupRes.valid).toBe(false);
    expect(dupRes.errors.some((e) => e.includes("Duplicate"))).toBe(true);

    // Zero input price rejected
    const zeroPrice: PriceBundle = {
      ...BUNDLED_ALPHA_PRICE_BUNDLE,
      models: [
        {
          ...BUNDLED_ALPHA_PRICE_BUNDLE.models[0]!,
          input_micro_usd_per_mtok: "0",
        },
      ],
    };
    expect(() => validatePriceBundle(zeroPrice)).toThrow(PriceBundleValidationError);

    // Float string rejected
    const floatPrice: PriceBundle = {
      ...BUNDLED_ALPHA_PRICE_BUNDLE,
      models: [
        {
          ...BUNDLED_ALPHA_PRICE_BUNDLE.models[0]!,
          output_micro_usd_per_mtok: "10.5",
        },
      ],
    };
    expect(() => validatePriceBundle(floatPrice)).toThrow(PriceBundleValidationError);

    // Missing model lookup throws in requireModelPricing
    expect(() => requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "nonexistent", "openai")).toThrow(
      RangeError,
    );
  });
});

describe("Pure-BigInt Usage Billing, Pre-Freeze, P1-9 Floor & E2 Fallback", () => {
  it("calculates exact micro-USD usage with ceil rounding and cache tiers", () => {
    const gpt4o = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o", "openai");
    // $2.50/MTok input, $10.00/MTok output, $1.25/MTok cache read
    // 1,000,000 input + 1,000,000 output = $12.50 = 12,500,000 micro-USD
    expect(
      calculateUsageMicroCredits({ input_tokens: 1_000_000n, output_tokens: 1_000_000n }, gpt4o),
    ).toBe(12_500_000n);

    // 1 single input token at 2,500,000 / 1,000,000 = 2.5 micro-USD -> ceil = 3 micro-USD
    expect(calculateUsageMicroCredits({ input_tokens: 1n, output_tokens: 0n }, gpt4o)).toBe(3n);

    // 0 tokens -> 0 micro-USD
    expect(calculateUsageMicroCredits({ input_tokens: 0n, output_tokens: 0n }, gpt4o)).toBe(0n);

    // Anthropic 5m cache write + cache read
    const sonnet = requireModelPricing(
      BUNDLED_ALPHA_PRICE_BUNDLE,
      "claude-sonnet-4-5",
      "anthropic",
    );
    // 1,000 uncached input ($3/MTok = 3,000 micro-USD)
    // + 500 output ($15/MTok = 7,500 micro-USD)
    // + 10,000 cache read ($0.30/MTok = 3,000 micro-USD)
    // + 2,000 cache write 5m ($3.75/MTok = 7,500 micro-USD)
    // Total = 21,000 micro-USD
    const breakdown = calculateUsageBreakdown(
      {
        input_tokens: 1_000n,
        output_tokens: 500n,
        cache_read_input_tokens: 10_000n,
        cache_creation_input_tokens: 2_000n,
      },
      sonnet,
    );
    expect(breakdown.total_micro_credits).toBe(21_000n);

    // OpenAI-style raw prompt_tokens including cached_tokens
    const openAiBreakdown = calculateUsageBreakdown(
      {
        input_tokens: 10_000n, // includes 8,000 cached tokens -> 2,000 uncached
        output_tokens: 1_000n,
        cache_read_input_tokens: 8_000n,
        input_tokens_include_cached: true,
      },
      gpt4o,
    );
    expect(openAiBreakdown.billable_input_tokens).toBe(2_000n);
    // 2,000 * 2.5 + 8,000 * 1.25 + 1,000 * 10 = 5,000 + 10,000 + 10,000 = 25,000 micro-USD
    expect(openAiBreakdown.total_micro_credits).toBe(25_000n);
  });

  it("respects reasoning_included_in_output both when true and when false", () => {
    const o3 = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "o3", "openai");
    // reasoning_included_in_output = true: reasoning_tokens is a subset of output_tokens
    const included = calculateUsageBreakdown(
      { input_tokens: 1_000n, output_tokens: 5_000n, reasoning_tokens: 4_000n },
      o3,
    );
    expect(included.billable_output_tokens).toBe(5_000n);
    // 1000*2 + 5000*8 = 42,000 micro-USD
    expect(included.total_micro_credits).toBe(42_000n);

    // Hypothetical separate-reasoning provider (reasoning_included_in_output = false)
    const separateReasoningModel: ModelPricingEntry = {
      ...o3,
      reasoning_included_in_output: false,
    };
    const separate = calculateUsageBreakdown(
      { input_tokens: 1_000n, output_tokens: 5_000n, reasoning_tokens: 4_000n },
      separateReasoningModel,
    );
    expect(separate.billable_output_tokens).toBe(9_000n);
    // 1000*2 + 9000*8 = 74,000 micro-USD
    expect(separate.total_micro_credits).toBe(74_000n);
  });

  it("computes ADR-3 §4 pre-freeze max with model default max_output_tokens and context_window cap", () => {
    const gpt4o = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o", "openai");
    // Explicit requestedMaxOutputTokens = 1000, textBytes = 3000 -> 1000 est input tokens
    // subtotal = 1000 * 2.5 + 1000 * 10 = 12,500 micro-USD; with 1.1x = 13,750 micro-USD
    expect(
      estimatePreFreezeMaxMicroCredits({ textBytes: 3_000n }, gpt4o, 1_000n),
    ).toBe(13_750n);

    // Omitted requestedMaxOutputTokens defaults to model.max_output_tokens (16384)
    const withDefault = estimatePreFreezeMaxMicroCredits({ textBytes: 3_000n }, gpt4o);
    const withExplicitModelMax = estimatePreFreezeMaxMicroCredits(
      { textBytes: 3_000n },
      gpt4o,
      gpt4o.max_output_tokens,
    );
    expect(withDefault).toBe(withExplicitModelMax);

    // 100 MB Base64 image does NOT wildly inflate pre-freeze (media capped at 16,384 tokens)
    const hundredMbMedia = estimatePreFreezeMaxMicroCredits(
      { textBytes: 300n, mediaBase64Bytes: 100_000_000n },
      gpt4o,
      1_000n,
    );
    // estInputTokens = 100 + 16384 = 16484; subtotal = 16484*2.5 + 1000*10 = 51,210; *1.1 = 56,331
    expect(hundredMbMedia).toBe(56_331n);

    // 100 MB raw text caps estInputTokens at context_window_tokens (128,000)
    const hundredMbText = estimatePreFreezeMaxMicroCredits(
      { textBytes: 100_000_000n },
      gpt4o,
      1_000n,
    );
    // estInputTokens = 128,000; subtotal = 128000*2.5 + 1000*10 = 330,000; *1.1 = 363,000
    expect(hundredMbText).toBe(363_000n);

    // safetyMarginBps < 10_000 rejected
    expect(() =>
      estimatePreFreezeMaxMicroCredits({ textBytes: 300n }, gpt4o, 100n, 9_999n),
    ).toThrow(RangeError);
  });

  it("computes model-price-aware P1-9 minimum pre-freeze floor", () => {
    const opus = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "claude-opus-4-1", "anthropic");
    const mini = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o-mini", "openai");

    expect(computeMinPreFreezeFloorMicroCredits(0n, opus)).toBe(0n);

    const opus1Mb = computeMinPreFreezeFloorMicroCredits(1_048_576n, opus);
    const mini1Mb = computeMinPreFreezeFloorMicroCredits(1_048_576n, mini);
    // Opus input ($15/MTok) is 100x more expensive than gpt-4o-mini ($0.15/MTok)
    expect(opus1Mb).toBe(7_680n); // 512 tokens * 15 micro-USD/tok
    expect(mini1Mb).toBe(77n); // ceil(512 * 150,000 / 1,000,000)
    expect(opus1Mb).toBeGreaterThan(mini1Mb * 90n);

    // 100 MB payload caps cleanly at 16,384 tokens
    expect(computeMinPreFreezeFloorMicroCredits(100_000_000n, opus)).toBe(245_760n);
  });

  it("computes deterministic zero-vocab E2 fallback with conservative reasoning multipliers", () => {
    const gpt4o = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o", "openai");
    const o3 = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "o3", "openai");
    const kimiThink = requireModelPricing(
      BUNDLED_ALPHA_PRICE_BUNDLE,
      "kimi-k2-thinking",
      "kimi",
    );

    // Standard model (10000 bps = 1.0x): 3000 text bytes -> 1000 in; 1500 out bytes -> 500 out
    const std = estimateE2FallbackBreakdown({ textBytes: 3_000n }, 1_500n, gpt4o);
    expect(std.estimated_input_tokens).toBe(1_000n);
    expect(std.estimated_output_tokens).toBe(500n);
    expect(std.total_micro_credits).toBe(7_500n); // 1000*2.5 + 500*10

    // Reasoning model o3 (20000 bps = 2.0x): 1500 out bytes -> 1000 billed out tokens
    const reasoning = estimateE2FallbackBreakdown({ textBytes: 3_000n }, 1_500n, o3);
    expect(reasoning.estimated_input_tokens).toBe(1_000n);
    expect(reasoning.estimated_output_tokens).toBe(1_000n);
    expect(reasoning.total_micro_credits).toBe(10_000n); // 1000*2 + 1000*8

    // 0 output bytes on disconnect before first token bills input only
    expect(estimateE2FallbackMicroCredits({ textBytes: 3_000n }, 0n, kimiThink)).toBe(600n);

    // Huge output bytes capped at model.max_output_tokens
    const capped = estimateE2FallbackBreakdown({ textBytes: 300n }, 100_000_000n, o3);
    expect(capped.estimated_output_tokens).toBe(BigInt(o3.max_output_tokens));
  });

  it("loads identically from the built CJS bundle (dist/cjs/index.js) as well as ESM", () => {
    const require = createRequire(import.meta.url);
    const cjs = require(join(REPO_ROOT, "dist/cjs/index.js")) as typeof import("../src/index.js");
    expect(cjs.BUNDLED_ALPHA_PRICE_HASH).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(cjs.BUNDLED_ALPHA_PRICE_BUNDLE.models).toHaveLength(22);
    const pricing = cjs.requireModelPricing(cjs.BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o", "openai");
    expect(
      cjs.calculateUsageMicroCredits({ input_tokens: 1_000n, output_tokens: 500n }, pricing),
    ).toBe(7_500n);
  });
});
