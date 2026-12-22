#!/usr/bin/env node
/**
 * 4-Target Immutable SHA-256 GitOps Fanout Script for `lotok-ai/costok` (`architecture.md` ADR-3 §4, `cicd.md` §7).
 *
 * Takes ONE validated Canonical JSON price bundle + its deterministic SHA-256 digest and fans it out to:
 *   1. LDO Authoritative `price_versions` (`ACTIVE`, previous -> `GRACE` for 5-10m; Fail-Closed)
 *   2. `KV_GATEWAY` (`price-bundle:<sha256>` immutable FIRST, then `price-snapshot:current` pointer `cacheTtl: 60`)
 *   3. Public Read-Only R2 (`prices.lotok.ai`, `lotok-public-catalog`, physically isolated from 4 workers):
 *        - `/v1/by-hash/<sha256>.json` (`Cache-Control: public, max-age=31536000, immutable`) FIRST
 *        - `/v1/latest.json` (`Cache-Control: public, s-maxage=60`, `ETag: "<sha256>"`)
 *        - Cloudflare Edge Cache purge for `/v1/latest.json`
 *   4. Release Manifest JSON (`dist/release-manifest.json` or `--manifest-out <path>`) for GitHub Release / npm OIDC.
 *
 * Safe by default: runs in `--dry-run` unless `--execute` is explicitly supplied.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import {
  canonicalizeJson,
  computeCanonicalSha256,
  validateSnapshotSchema,
} from "./validate-prices.mjs";

const PUBLIC_ORIGIN_BY_ENV = {
  production: "https://prices.lotok.ai",
  staging: "https://prices.lotok.dev",
};
const DEFAULT_GRACE_WINDOW_MINUTES = 10;

function requireEnv(env, key) {
  const val = env[key];
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Missing required environment variable for --execute fanout: ${key}`);
  }
  return val.trim();
}

function optionalEnv(env, key) {
  const val = env[key];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : "";
}

async function formatHttpError(label, res) {
  const body = await res.text().catch(() => "");
  const snippet = body.trim().slice(0, 400);
  return snippet ? `${label} failed: HTTP ${res.status} (${snippet})` : `${label} failed: HTTP ${res.status}`;
}

export async function runFanout(options = {}) {
  const repoDir = resolve(options.repoDir ?? new URL("..", import.meta.url).pathname);
  const execute = options.execute === true;
  const allowUnconfiguredLdo = options.allowUnconfiguredLdo === true;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const targetEnv = options.targetEnv ?? (optionalEnv(env, "FANOUT_ENV") || "production");
  if (targetEnv !== "production" && targetEnv !== "staging") {
    throw new Error(`Invalid target environment "${targetEnv}" (expected "production" or "staging")`);
  }
  const defaultOrigin = PUBLIC_ORIGIN_BY_ENV[targetEnv];
  const publicOrigin = (
    options.publicOrigin ?? (optionalEnv(env, "COSTOK_PUBLIC_ORIGIN") || defaultOrigin)
  ).replace(/\/$/, "");
  const graceWindowMinutes = Number(
    options.graceWindowMinutes ?? env.COSTOK_GRACE_WINDOW_MINUTES ?? DEFAULT_GRACE_WINDOW_MINUTES,
  );

  // Load and validate snapshot + latest index.
  const latestPath = join(repoDir, "data", "latest.json");
  const latestIndex = JSON.parse(readFileSync(latestPath, "utf8"));
  const snapshotRelPath = options.snapshotPath ?? latestIndex.snapshot_path;
  const snapshotAbsPath = resolve(repoDir, snapshotRelPath);
  const bundle = JSON.parse(readFileSync(snapshotAbsPath, "utf8"));

  const schemaErrors = validateSnapshotSchema(bundle, snapshotRelPath);
  if (schemaErrors.length > 0) {
    throw new Error(`Refusing fanout — invalid snapshot:\n- ${schemaErrors.join("\n- ")}`);
  }

  // Compute single canonical representation + SHA-256 shared across ALL 4 targets.
  const canonicalBundleJson = canonicalizeJson(bundle);
  const sha256 = await computeCanonicalSha256(bundle);
  const canonicalByteLength = Buffer.byteLength(canonicalBundleJson, "utf8");

  if (!options.snapshotPath && latestIndex.sha256 !== sha256) {
    throw new Error(
      `Refusing fanout — data/latest.json sha256 (${latestIndex.sha256}) != computed (${sha256})`,
    );
  }

  const kvPointerPayload = canonicalizeJson({
    bundle_id: bundle.bundle_id,
    effective_from_iso: bundle.effective_from_iso,
    engine_version: bundle.engine_version,
    model_count: bundle.models.length,
    sha256,
  });

  const publicLatestPayload = canonicalizeJson({
    bundle_id: bundle.bundle_id,
    by_hash_url: `${publicOrigin}/v1/by-hash/${sha256}.json`,
    effective_from_iso: bundle.effective_from_iso,
    engine_version: bundle.engine_version,
    model_count: bundle.models.length,
    schema_version: bundle.schema_version,
    sha256,
  });

  const ldoPublishPayload = {
    bundle_id: bundle.bundle_id,
    bundle_json: canonicalBundleJson,
    effective_from_iso: bundle.effective_from_iso,
    engine_version: bundle.engine_version,
    grace_window_minutes: graceWindowMinutes,
    price_hash: sha256,
    target_status: "ACTIVE",
    previous_active_transition: "GRACE",
  };

  const targetResults = {
    target_1_ldo_price_versions: {
      mode: execute ? "executed" : "dry-run",
      status: execute ? "pending" : "planned",
      price_hash: sha256,
      target_status: "ACTIVE",
      previous_active_transition: "GRACE",
      grace_window_minutes: graceWindowMinutes,
      canonical_bytes: canonicalByteLength,
    },
    target_2_kv_gateway: {
      mode: execute ? "executed" : "dry-run",
      status: execute ? "pending" : "planned",
      operations_ordered: [
        { key: `price-bundle:${sha256}`, immutable: true, bytes: canonicalByteLength },
        { key: "price-snapshot:current", cache_ttl_seconds: 60, bytes: Buffer.byteLength(kvPointerPayload, "utf8") },
      ],
    },
    target_3_public_r2_edge_api: {
      mode: execute ? "executed" : "dry-run",
      status: execute ? "pending" : "planned",
      origin: publicOrigin,
      bucket: env.CF_PUBLIC_CATALOG_BUCKET ?? "lotok-public-prices",
      operations_ordered: [
        {
          object_key: `v1/by-hash/${sha256}.json`,
          public_url: `${publicOrigin}/v1/by-hash/${sha256}.json`,
          cache_control: "public, max-age=31536000, immutable",
          bytes: canonicalByteLength,
        },
        {
          object_key: "v1/latest.json",
          public_url: `${publicOrigin}/v1/latest.json`,
          cache_control: "public, s-maxage=60",
          etag: `"${sha256}"`,
          bytes: Buffer.byteLength(publicLatestPayload, "utf8"),
        },
        {
          action: "edge_cache_purge",
          urls: [`${publicOrigin}/v1/latest.json`],
        },
      ],
    },
    target_4_release_manifest: {
      mode: execute ? "executed" : "dry-run",
      status: "written",
      path: "",
    },
  };

  if (execute) {
    // Target 1: LDO authoritative `price_versions` (ACTIVE / GRACE)
    const ldoUrl = optionalEnv(env, "LOTOK_LDO_PUBLISH_URL");
    const ldoToken = optionalEnv(env, "LOTOK_LDO_PUBLISH_TOKEN");
    if (ldoUrl && !ldoToken) {
      throw new Error("Missing required environment variable for --execute fanout: LOTOK_LDO_PUBLISH_TOKEN");
    }
    if (!ldoUrl && ldoToken) {
      throw new Error("Missing required environment variable for --execute fanout: LOTOK_LDO_PUBLISH_URL");
    }
    if (ldoUrl && ldoToken) {
      const ldoHeaders = {
        "content-type": "application/json; charset=utf-8",
        authorization: `Bearer ${ldoToken}`,
      };
      if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) {
        ldoHeaders["CF-Access-Client-Id"] = env.CF_ACCESS_CLIENT_ID;
        ldoHeaders["CF-Access-Client-Secret"] = env.CF_ACCESS_CLIENT_SECRET;
      }
      const ldoRes = await fetchImpl(ldoUrl, {
        method: "POST",
        headers: ldoHeaders,
        body: JSON.stringify(ldoPublishPayload),
      });
      if (!ldoRes.ok) {
        throw new Error(await formatHttpError("Target 1 (LDO price_versions)", ldoRes));
      }
      targetResults.target_1_ldo_price_versions.status = "ok";
    } else if (allowUnconfiguredLdo) {
      targetResults.target_1_ldo_price_versions.status = "skipped_unconfigured";
      targetResults.target_1_ldo_price_versions.reason =
        "LOTOK_LDO_PUBLISH_URL and LOTOK_LDO_PUBLISH_TOKEN are not configured";
      process.stderr.write(
        "WARN: Target 1 (LDO price_versions) skipped because LOTOK_LDO_PUBLISH_URL and LOTOK_LDO_PUBLISH_TOKEN are not configured (--allow-unconfigured-ldo).\n",
      );
    } else {
      requireEnv(env, "LOTOK_LDO_PUBLISH_URL");
    }

    // Target 2: KV_GATEWAY — write immutable bundle FIRST, then pointer.
    const accountId = requireEnv(env, "CF_ACCOUNT_ID");
    const kvNamespaceId = requireEnv(env, "CF_KV_GATEWAY_NAMESPACE_ID");
    const kvToken = requireEnv(env, "CF_KV_PUBLISH_TOKEN");
    const kvBase = `https://api.cloudflare.com/client/v4/accounts/${accountId}/storage/kv/namespaces/${kvNamespaceId}/values`;

    const kvBundleRes = await fetchImpl(`${kvBase}/${encodeURIComponent(`price-bundle:${sha256}`)}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${kvToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: canonicalBundleJson,
    });
    if (!kvBundleRes.ok) {
      throw new Error(await formatHttpError(`Target 2 (KV_GATEWAY price-bundle:${sha256})`, kvBundleRes));
    }

    const kvPtrRes = await fetchImpl(`${kvBase}/${encodeURIComponent("price-snapshot:current")}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${kvToken}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: kvPointerPayload,
    });
    if (!kvPtrRes.ok) {
      throw new Error(await formatHttpError("Target 2 (KV_GATEWAY price-snapshot:current)", kvPtrRes));
    }
    targetResults.target_2_kv_gateway.status = "ok";

    // Target 3: Public Read-Only R2 (`lotok-public-catalog` -> `prices.lotok.ai`) + Edge Cache purge.
    const r2Bucket = requireEnv(env, "CF_PUBLIC_CATALOG_BUCKET");
    const r2Token = requireEnv(env, "CF_R2_PUBLISH_TOKEN");
    const r2Base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${encodeURIComponent(r2Bucket)}/objects`;

    // 3a. Immutable by-hash object FIRST.
    const r2HashRes = await fetchImpl(`${r2Base}/v1/by-hash/${sha256}.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${r2Token}`,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=31536000, immutable",
      },
      body: canonicalBundleJson,
    });
    if (!r2HashRes.ok) {
      throw new Error(await formatHttpError(`Target 3 (R2 /v1/by-hash/${sha256}.json)`, r2HashRes));
    }

    // 3b. Mutable /v1/latest.json pointer (s-maxage=60 + ETag).
    const r2LatestRes = await fetchImpl(`${r2Base}/v1/latest.json`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${r2Token}`,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, s-maxage=60",
        "x-costok-sha256": sha256,
      },
      body: publicLatestPayload,
    });
    if (!r2LatestRes.ok) {
      throw new Error(await formatHttpError("Target 3 (R2 /v1/latest.json)", r2LatestRes));
    }

    // 3c. Edge Cache purge for /v1/latest.json.
    const zoneId = requireEnv(env, "CF_PUBLIC_CATALOG_ZONE_ID");
    const purgeRes = await fetchImpl(
      `https://api.cloudflare.com/client/v4/zones/${zoneId}/purge_cache`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${r2Token}`,
          "content-type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ files: [`${publicOrigin}/v1/latest.json`] }),
      },
    );
    if (!purgeRes.ok) {
      throw new Error(await formatHttpError("Target 3 (Edge Cache purge /v1/latest.json)", purgeRes));
    }
    targetResults.target_3_public_r2_edge_api.status = "ok";
  }

  // Target 4: Deterministic release manifest output.
  const manifestOut = resolve(
    repoDir,
    options.manifestOut ?? join("dist", "release-manifest.json"),
  );
  targetResults.target_4_release_manifest.path = manifestOut;

  const pkg = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
  const manifest = {
    schema_version: "1.0.0",
    environment: targetEnv,
    package_name: pkg.name,
    package_version: pkg.version,
    bundle_id: bundle.bundle_id,
    engine_version: bundle.engine_version,
    effective_from_iso: bundle.effective_from_iso,
    sha256,
    canonical_bytes: canonicalByteLength,
    model_count: bundle.models.length,
    targets: targetResults,
  };

  mkdirSync(dirname(manifestOut), { recursive: true });
  writeFileSync(manifestOut, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  return {
    manifest,
    canonicalBundleJson,
    sha256,
    manifestPath: manifestOut,
  };
}

function parseArgs(argv) {
  const opts = { execute: false, allowUnconfiguredLdo: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--execute") {
      opts.execute = true;
    } else if (arg === "--dry-run") {
      opts.execute = false;
    } else if (arg === "--allow-unconfigured-ldo") {
      opts.allowUnconfiguredLdo = true;
    } else if (arg === "--env" && argv[i + 1]) {
      opts.targetEnv = argv[++i];
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.repoDir = argv[++i];
    } else if (arg === "--snapshot" && argv[i + 1]) {
      opts.snapshotPath = argv[++i];
    } else if (arg === "--manifest-out" && argv[i + 1]) {
      opts.manifestOut = argv[++i];
    }
  }
  return opts;
}

const isDirectEntry =
  typeof process.argv[1] === "string" && process.argv[1].endsWith("fanout.mjs");

if (isDirectEntry) {
  const opts = parseArgs(process.argv.slice(2));
  runFanout(opts).then(
    (res) => {
      process.stdout.write(
        `OK: costok 4-target fanout (${opts.execute ? "EXECUTE" : "DRY-RUN"} · ${res.manifest.environment}) succeeded.\n` +
          `  public_origin:   ${res.manifest.targets.target_3_public_r2_edge_api.origin}\n` +
          `  bundle_id:       ${res.manifest.bundle_id}\n` +
          `  sha256:          ${res.sha256}\n` +
          `  canonical_bytes: ${res.manifest.canonical_bytes}\n` +
          `  target_1_ldo:    ${res.manifest.targets.target_1_ldo_price_versions.status}\n` +
          `  target_2_kv:     ${res.manifest.targets.target_2_kv_gateway.status}\n` +
          `  target_3_r2:     ${res.manifest.targets.target_3_public_r2_edge_api.status}\n` +
          `  manifest:        ${res.manifestPath}\n`,
      );
    },
    (err) => {
      process.stderr.write(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
