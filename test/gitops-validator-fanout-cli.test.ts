import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BUNDLED_ALPHA_PRICE_BUNDLE,
  BUNDLED_ALPHA_PRICE_HASH,
  calculateUsageMicroCredits,
  estimateE2FallbackMicroCredits,
  requireModelPricing,
  verifyReceipt,
  type PriceBundle,
  type ReceiptPayload,
} from "../src/index.js";
import { runCli } from "../src/cli.js";
import {
  checkCrossRepoParity,
  computeCanonicalSha256,
  findRawJsonFloatTokens,
  validatePriceRepository,
  validateSpikeGuard,
} from "../scripts/validate-prices.mjs";
import { runFanout } from "../scripts/fanout.mjs";

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cloneBundledSnapshot(): PriceBundle {
  return JSON.parse(JSON.stringify(BUNDLED_ALPHA_PRICE_BUNDLE)) as PriceBundle;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("GitOps Anti-Poisoning Price Validator (scripts/validate-prices.mjs)", () => {
  it("validates the live costok repository cleanly", async () => {
    const res = await validatePriceRepository({ repoDir: REPO_ROOT, skipGit: true });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);
    expect(res.latestHash).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(res.modelCount).toBe(22);
  });

  it("detects and rejects raw float and scientific-notation literals in JSON", () => {
    expect(findRawJsonFloatTokens('{"a": 100, "b": "1.5"}')).toEqual([]);
    expect(findRawJsonFloatTokens('{"a": 1.5, "b": 1e6}')).toEqual(["1.5", "1e6"]);
  });

  it("rejects zero/negative prices, raw floats, and tampered latest.json SHA-256 in full repository validation", async () => {
    const dir = createTempDir("costok-bad-repo-");
    mkdirSync(join(dir, "data", "snapshots"), { recursive: true });

    const snap = cloneBundledSnapshot();
    const m0 = snap.models[0]! as {
      input_micro_usd_per_mtok: string;
      output_micro_usd_per_mtok: string;
      context_window_tokens: number;
    };
    m0.input_micro_usd_per_mtok = "0";
    m0.output_micro_usd_per_mtok = "-500";
    // Inject a raw float into snapshot JSON text too
    const rawWithFloat = JSON.stringify(snap, null, 2).replace(
      `"context_window_tokens": ${String(m0.context_window_tokens)}`,
      `"context_window_tokens": 200000.5`,
    );
    writeFileSync(join(dir, "data", "snapshots", "2026-12-22-alpha-v1.json"), rawWithFloat, "utf8");
    writeFileSync(
      join(dir, "data", "latest.json"),
      JSON.stringify({
        schema_version: "1.0.0",
        bundle_id: "2026-12-22-alpha-v1",
        snapshot_path: "data/snapshots/2026-12-22-alpha-v1.json",
        sha256: "f".repeat(64),
        model_count: 22,
      }),
      "utf8",
    );

    const res = await validatePriceRepository({ repoDir: dir, skipGit: true });
    expect(res.ok).toBe(false);
    expect(res.errors.some((e: string) => e.includes("raw float/scientific"))).toBe(true);
    expect(res.errors.some((e: string) => e.includes("zero or negative price forbidden"))).toBe(true);
    expect(res.errors.some((e: string) => e.includes("unsigned decimal integer string"))).toBe(true);

    // Separate valid-integer snapshot with tampered latest.json SHA-256 -> exact sha256 mismatch error
    const cleanSnap = cloneBundledSnapshot();
    writeFileSync(
      join(dir, "data", "snapshots", "2026-12-22-alpha-v1.json"),
      `${JSON.stringify(cleanSnap, null, 2)}\n`,
      "utf8",
    );
    const hashRes = await validatePriceRepository({ repoDir: dir, skipGit: true });
    expect(hashRes.ok).toBe(false);
    expect(hashRes.errors.some((e: string) => e.includes("sha256 mismatch"))).toBe(true);
  });

  it("enforces the >50% extreme spike/drop guard and allows explicit price_change_override", () => {
    const prev = cloneBundledSnapshot();

    // Exactly +50% change -> ALLOWED without override
    const atBoundary = cloneBundledSnapshot();
    const boundaryModel = atBoundary.models.find((m) => m.canonical_model_slug === "gpt-4o")!;
    (boundaryModel as { input_micro_usd_per_mtok: string }).input_micro_usd_per_mtok = "3750000"; // 2.5M -> 3.75M (+50%)
    expect(validateSpikeGuard(prev, atBoundary)).toEqual([]);

    // +51% jump without override -> REJECTED
    const spikeUp = cloneBundledSnapshot();
    const spikeUpModel = spikeUp.models.find((m) => m.canonical_model_slug === "gpt-4o")!;
    (spikeUpModel as { input_micro_usd_per_mtok: string }).input_micro_usd_per_mtok = "3775000"; // +51%
    const upErrors = validateSpikeGuard(prev, spikeUp);
    expect(upErrors.length).toBe(1);
    expect(upErrors[0]).toContain("Extreme price spike guard (>50%)");

    // -60% drop without override -> REJECTED
    const spikeDown = cloneBundledSnapshot();
    const spikeDownModel = spikeDown.models.find((m) => m.canonical_model_slug === "o3")!;
    (spikeDownModel as { output_micro_usd_per_mtok: string }).output_micro_usd_per_mtok = "3000000"; // 8M -> 3M (-62.5%)
    expect(validateSpikeGuard(prev, spikeDown).length).toBe(1);

    // +100% jump WITH explicit price_change_override -> ALLOWED
    const withOverride = cloneBundledSnapshot();
    const overrideModel = withOverride.models.find((m) => m.canonical_model_slug === "gpt-4o")! as {
      input_micro_usd_per_mtok: string;
      price_change_override?: { reason: string; approved_by: string; source_url: string };
    };
    overrideModel.input_micro_usd_per_mtok = "5000000";
    overrideModel.price_change_override = {
      reason: "Official OpenAI pricing revision effective 2027-01-01",
      approved_by: "founder@lotok.ai",
      source_url: "https://openai.com/api/pricing/",
    };
    expect(validateSpikeGuard(prev, withOverride)).toEqual([]);
  });

  it("enforces historical snapshot immutability against git history while allowing appending new snapshots", async () => {
    const dir = createTempDir("costok-git-immut-");
    mkdirSync(join(dir, "data", "snapshots"), { recursive: true });

    const snap1 = cloneBundledSnapshot();
    const snap1Path = join(dir, "data", "snapshots", "2026-12-22-alpha-v1.json");
    writeFileSync(snap1Path, `${JSON.stringify(snap1, null, 2)}\n`, "utf8");
    const hash1 = await computeCanonicalSha256(snap1);
    writeFileSync(
      join(dir, "data", "latest.json"),
      `${JSON.stringify(
        {
          schema_version: "1.0.0",
          bundle_id: snap1.bundle_id,
          snapshot_id: snap1.bundle_id,
          snapshot_path: "data/snapshots/2026-12-22-alpha-v1.json",
          sha256: hash1,
          model_count: snap1.models.length,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    execFileSync("git", ["-C", dir, "init", "-b", "main"], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "config", "user.name", "Test"], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "config", "user.email", "test@lotok.ai"], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
    execFileSync("git", ["-C", dir, "commit", "-m", "initial snapshot"], { stdio: "ignore" });

    // 1. Clean repo passes
    const cleanRes = await validatePriceRepository({ repoDir: dir, baseRef: "HEAD" });
    expect(cleanRes.ok).toBe(true);

    // 2. Appending a new snapshot (<= 50% change) and updating latest.json PASSES
    const snap2 = cloneBundledSnapshot();
    (snap2 as { bundle_id: string }).bundle_id = "2026-12-23-alpha-v2";
    const gpt4o = snap2.models.find((m) => m.canonical_model_slug === "gpt-4o")! as {
      input_micro_usd_per_mtok: string;
    };
    gpt4o.input_micro_usd_per_mtok = "2600000"; // +4%
    writeFileSync(
      join(dir, "data", "snapshots", "2026-12-23-alpha-v2.json"),
      `${JSON.stringify(snap2, null, 2)}\n`,
      "utf8",
    );
    const hash2 = await computeCanonicalSha256(snap2);
    writeFileSync(
      join(dir, "data", "latest.json"),
      `${JSON.stringify(
        {
          schema_version: "1.0.0",
          bundle_id: snap2.bundle_id,
          snapshot_id: snap2.bundle_id,
          snapshot_path: "data/snapshots/2026-12-23-alpha-v2.json",
          sha256: hash2,
          model_count: snap2.models.length,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    const appendRes = await validatePriceRepository({ repoDir: dir, baseRef: "HEAD" });
    expect(appendRes.ok).toBe(true);

    // 3. Mutating the historical committed snapshot FAILS CLOSED
    writeFileSync(snap1Path, `${JSON.stringify(snap1, null, 2)}\n\n`, "utf8");
    const mutatedRes = await validatePriceRepository({ repoDir: dir, baseRef: "HEAD" });
    expect(mutatedRes.ok).toBe(false);
    expect(mutatedRes.errors.some((e: string) => e.includes("Historical snapshot immutability"))).toBe(
      true,
    );

    // 4. Deleting the historical committed snapshot ALSO FAILS CLOSED
    rmSync(snap1Path);
    const deletedRes = await validatePriceRepository({ repoDir: dir, baseRef: "HEAD" });
    expect(deletedRes.ok).toBe(false);
    expect(deletedRes.errors.some((e: string) => e.includes("was deleted"))).toBe(true);
  });

  it("enforces cross-repo --portok-registry listing consistency (Fail-Closed on missing or extra pairs)", () => {
    const dir = createTempDir("costok-portok-parity-");
    mkdirSync(join(dir, "data", "snapshots"), { recursive: true });
    const matchingPath = join(dir, "data", "snapshots", "2026-12-22-alpha-v1.json");
    writeFileSync(
      matchingPath,
      JSON.stringify({
        schema_version: "1.0.0",
        bundle_id: "2026-12-22-alpha-v1",
        models: BUNDLED_ALPHA_PRICE_BUNDLE.models.map((m) => ({
          canonical_model_slug: m.canonical_model_slug,
          provider_slug: m.provider_slug,
          upstream_model_id: m.canonical_model_slug,
        })),
      }),
      "utf8",
    );
    const latestPtrPath = join(dir, "data", "latest.json");
    writeFileSync(
      latestPtrPath,
      JSON.stringify({
        schema_version: "1.0.0",
        bundle_id: "2026-12-22-alpha-v1",
        snapshot_path: "data/snapshots/2026-12-22-alpha-v1.json",
      }),
      "utf8",
    );
    expect(checkCrossRepoParity(BUNDLED_ALPHA_PRICE_BUNDLE, matchingPath)).toEqual([]);
    expect(checkCrossRepoParity(BUNDLED_ALPHA_PRICE_BUNDLE, latestPtrPath)).toEqual([]);

    // Missing one pair in portok -> FAIL
    const missingPath = join(dir, "portok-missing.json");
    writeFileSync(
      missingPath,
      JSON.stringify({
        models: BUNDLED_ALPHA_PRICE_BUNDLE.models.slice(1).map((m) => ({
          canonical_model_slug: m.canonical_model_slug,
          provider_slug: m.provider_slug,
        })),
      }),
      "utf8",
    );
    const missingErrs = checkCrossRepoParity(BUNDLED_ALPHA_PRICE_BUNDLE, missingPath);
    expect(missingErrs.length).toBe(1);
    expect(missingErrs[0]).toContain("missing in portok");

    // Extra pair in portok -> FAIL
    const extraPath = join(dir, "portok-extra.json");
    writeFileSync(
      extraPath,
      JSON.stringify({
        models: [
          ...BUNDLED_ALPHA_PRICE_BUNDLE.models.map((m) => ({
            canonical_model_slug: m.canonical_model_slug,
            provider_slug: m.provider_slug,
          })),
          { canonical_model_slug: "gemini-2.5-pro", provider_slug: "google" },
        ],
      }),
      "utf8",
    );
    const extraErrs = checkCrossRepoParity(BUNDLED_ALPHA_PRICE_BUNDLE, extraPath);
    expect(extraErrs.length).toBe(1);
    expect(extraErrs[0]).toContain("missing in costok");
  });
});

describe("4-Target Immutable SHA-256 Fanout (scripts/fanout.mjs)", () => {
  it("runs dry-run with zero network calls and writes deterministic release manifest", async () => {
    const outDir = createTempDir("costok-fanout-dry-");
    const manifestPath = join(outDir, "release-manifest.json");
    let fetchCalled = false;

    const res = await runFanout({
      repoDir: REPO_ROOT,
      execute: false,
      manifestOut: manifestPath,
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("unexpected", { status: 500 });
      },
    });

    expect(fetchCalled).toBe(false);
    expect(res.sha256).toBe(BUNDLED_ALPHA_PRICE_HASH);
    const written = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      sha256: string;
      model_count: number;
      targets: Record<string, unknown>;
    };
    expect(written.sha256).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(written.model_count).toBe(22);
    expect(Object.keys(written.targets)).toEqual([
      "target_1_ldo_price_versions",
      "target_2_kv_gateway",
      "target_3_public_r2_edge_api",
      "target_4_release_manifest",
    ]);
  });

  it("executes all 4 targets in safe immutable-before-pointer order and fails closed on missing env", async () => {
    const outDir = createTempDir("costok-fanout-exec-");
    const manifestPath = join(outDir, "release-manifest.json");

    // Missing env fails closed
    await expect(
      runFanout({
        repoDir: REPO_ROOT,
        execute: true,
        manifestOut: manifestPath,
        env: {},
      }),
    ).rejects.toThrow("Missing required environment variable");

    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> =
      [];

    const res = await runFanout({
      repoDir: REPO_ROOT,
      execute: true,
      manifestOut: manifestPath,
      env: {
        LOTOK_LDO_PUBLISH_URL: "https://admin.lotok.dev/internal/price-versions",
        LOTOK_LDO_PUBLISH_TOKEN: "test-ldo-token",
        CF_ACCOUNT_ID: "acc_test_123",
        CF_KV_GATEWAY_NAMESPACE_ID: "kv_ns_456",
        CF_KV_PUBLISH_TOKEN: "test-kv-token",
        CF_PUBLIC_CATALOG_BUCKET: "lotok-public-catalog",
        CF_PUBLIC_CATALOG_ZONE_ID: "zone_789",
        CF_R2_PUBLISH_TOKEN: "test-r2-token",
      },
      fetchImpl: async (url: string, init?: RequestInit) => {
        calls.push({
          url,
          method: init?.method ?? "GET",
          headers: (init?.headers ?? {}) as Record<string, string>,
          body: String(init?.body ?? ""),
        });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });

    // Exact 6 HTTP calls in immutable-first order:
    // 0: LDO POST price_versions
    // 1: KV PUT price-bundle:<sha256>
    // 2: KV PUT price-snapshot:current
    // 3: R2 PUT /v1/by-hash/<sha256>.json (immutable)
    // 4: R2 PUT /v1/latest.json (s-maxage=60)
    // 5: Zone POST purge_cache (/v1/latest.json)
    expect(calls).toHaveLength(6);
    expect(calls[0]!.url).toBe("https://admin.lotok.dev/internal/price-versions");
    expect(calls[1]!.url).toContain(encodeURIComponent(`price-bundle:${BUNDLED_ALPHA_PRICE_HASH}`));
    expect(calls[1]!.body).toBe(res.canonicalBundleJson);
    expect(calls[2]!.url).toContain(encodeURIComponent("price-snapshot:current"));
    expect(calls[3]!.url).toContain(`/v1/by-hash/${BUNDLED_ALPHA_PRICE_HASH}.json`);
    expect(calls[3]!.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(calls[3]!.body).toBe(res.canonicalBundleJson);
    expect(calls[4]!.url).toContain("/v1/latest.json");
    expect(calls[4]!.headers["cache-control"]).toBe("public, s-maxage=60");
    expect(calls[5]!.url).toContain("/zones/zone_789/purge_cache");
  });

  it("allows skipping unconfigured LDO Target 1 ONLY when allowUnconfiguredLdo is true while still failing closed on partial LDO or missing CF env", async () => {
    const outDir = createTempDir("costok-fanout-skip-ldo-");
    const manifestPath = join(outDir, "release-manifest.json");

    // Partial LDO config MUST still fail closed even when allowUnconfiguredLdo=true
    await expect(
      runFanout({
        repoDir: REPO_ROOT,
        execute: true,
        allowUnconfiguredLdo: true,
        manifestOut: manifestPath,
        env: {
          LOTOK_LDO_PUBLISH_URL: "https://admin.lotok.ai/internal/price-versions",
          CF_ACCOUNT_ID: "acc_test_123",
          CF_KV_GATEWAY_NAMESPACE_ID: "kv_ns_456",
          CF_KV_PUBLISH_TOKEN: "test-kv-token",
          CF_PUBLIC_CATALOG_BUCKET: "lotok-public-prices",
          CF_PUBLIC_CATALOG_ZONE_ID: "zone_789",
          CF_R2_PUBLISH_TOKEN: "test-r2-token",
        },
      }),
    ).rejects.toThrow("LOTOK_LDO_PUBLISH_TOKEN");

    const calls: Array<{ url: string; method: string }> = [];
    const res = await runFanout({
      repoDir: REPO_ROOT,
      execute: true,
      allowUnconfiguredLdo: true,
      manifestOut: manifestPath,
      env: {
        CF_ACCOUNT_ID: "acc_test_123",
        CF_KV_GATEWAY_NAMESPACE_ID: "kv_ns_456",
        CF_KV_PUBLISH_TOKEN: "test-kv-token",
        CF_PUBLIC_CATALOG_BUCKET: "lotok-public-prices",
        CF_PUBLIC_CATALOG_ZONE_ID: "zone_789",
        CF_R2_PUBLISH_TOKEN: "test-r2-token",
      },
      fetchImpl: async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET" });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });

    expect(res.manifest.targets.target_1_ldo_price_versions?.status).toBe("skipped_unconfigured");
    expect(res.manifest.targets.target_2_kv_gateway?.status).toBe("ok");
    expect(res.manifest.targets.target_3_public_r2_edge_api?.status).toBe("ok");
    expect(calls).toHaveLength(5);
    expect(calls[0]!.url).toContain(encodeURIComponent(`price-bundle:${BUNDLED_ALPHA_PRICE_HASH}`));
    expect(calls[1]!.url).toContain(encodeURIComponent("price-snapshot:current"));
    expect(calls[2]!.url).toContain(`/buckets/lotok-public-prices/objects/v1/by-hash/${BUNDLED_ALPHA_PRICE_HASH}.json`);
    expect(calls[3]!.url).toContain("/buckets/lotok-public-prices/objects/v1/latest.json");
    expect(calls[4]!.url).toContain("/zones/zone_789/purge_cache");
  });

  it("switches public origin and Cloudflare Cache Purge URL to prices.lotok.dev when targeting staging", async () => {
    const outDir = createTempDir("costok-fanout-staging-");
    const manifestPath = join(outDir, "release-manifest.json");

    await expect(
      runFanout({
        repoDir: REPO_ROOT,
        execute: false,
        targetEnv: "invalid",
        manifestOut: manifestPath,
      }),
    ).rejects.toThrow("Invalid target environment");

    const calls: Array<{ url: string; method: string; body: string }> = [];
    const res = await runFanout({
      repoDir: REPO_ROOT,
      execute: true,
      allowUnconfiguredLdo: true,
      manifestOut: manifestPath,
      env: {
        FANOUT_ENV: "staging",
        CF_ACCOUNT_ID: "acc_staging_123",
        CF_KV_GATEWAY_NAMESPACE_ID: "kv_staging_456",
        CF_KV_PUBLISH_TOKEN: "test-kv-token",
        CF_PUBLIC_CATALOG_BUCKET: "lotok-public-prices",
        CF_PUBLIC_CATALOG_ZONE_ID: "zone_lotok_dev",
        CF_R2_PUBLISH_TOKEN: "test-r2-token",
      },
      fetchImpl: async (url: string, init?: RequestInit) => {
        calls.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      },
    });

    expect(res.manifest.environment).toBe("staging");
    expect(res.manifest.targets.target_3_public_r2_edge_api?.origin).toBe("https://prices.lotok.dev");
    const latestPut = calls.find((c) => c.url.endsWith("/objects/v1/latest.json"));
    expect(latestPut).toBeDefined();
    expect(JSON.parse(latestPut!.body)).toMatchObject({
      by_hash_url: `https://prices.lotok.dev/v1/by-hash/${BUNDLED_ALPHA_PRICE_HASH}.json`,
      sha256: BUNDLED_ALPHA_PRICE_HASH,
    });
    const purgeCall = calls.find((c) => c.url.includes("/zones/zone_lotok_dev/purge_cache"));
    expect(purgeCall).toBeDefined();
    expect(JSON.parse(purgeCall!.body)).toEqual({
      files: ["https://prices.lotok.dev/v1/latest.json"],
    });
  });
});

describe("Offline Receipt Verification & CLI (src/verify.ts & src/cli.ts)", () => {
  it("verifies exact usage receipts, E2 estimated receipts, and cumulative-floor escrow checks", async () => {
    const sonnet = requireModelPricing(
      BUNDLED_ALPHA_PRICE_BUNDLE,
      "claude-sonnet-4-5",
      "anthropic",
    );
    const exactMicro = calculateUsageMicroCredits(
      {
        input_tokens: 2_000n,
        output_tokens: 800n,
        cache_read_input_tokens: 5_000n,
        cache_creation_input_tokens: 1_000n,
      },
      sonnet,
    );

    const receipt: ReceiptPayload = {
      request_id: "req_test_001",
      canonical_model_slug: "claude-sonnet-4-5",
      provider_slug: "anthropic",
      price_hash: BUNDLED_ALPHA_PRICE_HASH,
      actual_micro_credits: exactMicro.toString(10),
      usage: {
        input_tokens: "2000",
        output_tokens: "800",
        cache_read_input_tokens: "5000",
        cache_creation_input_tokens: "1000",
      },
      escrow_checks: [
        {
          lot_size_micro_credits: "100000000",
          new_used_micro_credits: "20000000",
          total_pool_micro_usd: "49000000",
          already_released_micro_usd: "0",
          released_delta_micro_usd: "9800000",
        },
      ],
    };

    const okResult = await verifyReceipt(receipt, BUNDLED_ALPHA_PRICE_BUNDLE, {
      expectedHash: BUNDLED_ALPHA_PRICE_HASH,
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.delta_micro_credits).toBe(0n);

    // Tampered actual_micro_credits -> FAILS
    const tampered = await verifyReceipt(
      { ...receipt, actual_micro_credits: (exactMicro + 1n).toString(10) },
      BUNDLED_ALPHA_PRICE_BUNDLE,
    );
    expect(tampered.ok).toBe(false);
    expect(tampered.delta_micro_credits).toBe(1n);

    // E2 estimated receipt verification
    const o3 = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "o3", "openai");
    const e2Micro = estimateE2FallbackMicroCredits({ textBytes: 6_000n }, 3_000n, o3);
    const e2Result = await verifyReceipt(
      {
        canonical_model_slug: "o3",
        provider_slug: "openai",
        price_hash: BUNDLED_ALPHA_PRICE_HASH,
        actual_micro_credits: e2Micro.toString(10),
        estimated: true,
        e2_fallback: {
          text_bytes: "6000",
          output_bytes: "3000",
        },
      },
      BUNDLED_ALPHA_PRICE_BUNDLE,
    );
    expect(e2Result.ok).toBe(true);
    expect(e2Result.estimated).toBe(true);
  });

  it("executes costok CLI commands (verify, hash, calc) both in-process and via built dist/esm/cli.js", async () => {
    const dir = createTempDir("costok-cli-");
    const gpt4o = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "gpt-4o", "openai");
    const exactMicro = calculateUsageMicroCredits(
      { input_tokens: 1_000n, output_tokens: 500n },
      gpt4o,
    );

    const validReceiptPath = join(dir, "valid-receipt.json");
    writeFileSync(
      validReceiptPath,
      JSON.stringify({
        canonical_model_slug: "gpt-4o",
        provider_slug: "openai",
        price_hash: BUNDLED_ALPHA_PRICE_HASH,
        actual_micro_credits: exactMicro.toString(10),
        usage: { input_tokens: 1000, output_tokens: 500 },
      }),
      "utf8",
    );

    const badReceiptPath = join(dir, "bad-receipt.json");
    writeFileSync(
      badReceiptPath,
      JSON.stringify({
        canonical_model_slug: "gpt-4o",
        provider_slug: "openai",
        price_hash: BUNDLED_ALPHA_PRICE_HASH,
        actual_micro_credits: "999999",
        usage: { input_tokens: 1000, output_tokens: 500 },
      }),
      "utf8",
    );

    // 1. In-process CLI verify (pass)
    let out = "";
    let err = "";
    const codePass = await runCli(
      [
        "verify",
        "--receipt",
        validReceiptPath,
        "--bundle",
        join(REPO_ROOT, "data/snapshots/2026-12-22-alpha-v1.json"),
        "--hash",
        BUNDLED_ALPHA_PRICE_HASH,
        "--json",
      ],
      {
        stdout: (t) => {
          out += t;
        },
        stderr: (t) => {
          err += t;
        },
      },
    );
    expect(codePass).toBe(0);
    expect(err).toBe("");
    const parsedOut = JSON.parse(out) as { ok: boolean; expected_micro_credits: string };
    expect(parsedOut.ok).toBe(true);
    expect(parsedOut.expected_micro_credits).toBe("7500");

    // 2. In-process CLI verify (fail)
    let badErr = "";
    const codeFail = await runCli(["verify", "--receipt", badReceiptPath], {
      stdout: () => {},
      stderr: (t) => {
        badErr += t;
      },
    });
    expect(codeFail).toBe(1);
    expect(badErr).toContain("actual_micro_credits mismatch");

    // 3. Subprocess test against compiled `dist/esm/cli.js` binary
    const cliBin = join(REPO_ROOT, "dist/esm/cli.js");
    const hashStdout = execFileSync(
      process.execPath,
      [cliBin, "hash", join(REPO_ROOT, "data/snapshots/2026-12-22-alpha-v1.json")],
      { encoding: "utf8" },
    ).trim();
    expect(hashStdout).toBe(BUNDLED_ALPHA_PRICE_HASH);

    const calcStdout = execFileSync(
      process.execPath,
      [
        cliBin,
        "calc",
        "--model",
        "gpt-4o",
        "--provider",
        "openai",
        "--input",
        "1000",
        "--output",
        "500",
        "--json",
      ],
      { encoding: "utf8" },
    );
    const calcParsed = JSON.parse(calcStdout) as {
      price_hash: string;
      breakdown: { total_micro_credits: string };
    };
    expect(calcParsed.price_hash).toBe(BUNDLED_ALPHA_PRICE_HASH);
    expect(calcParsed.breakdown.total_micro_credits).toBe("7500");
  });
});
