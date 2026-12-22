#!/usr/bin/env node
/**
 * GitOps Anti-Poisoning & Cross-Repo Price Table Validator for `lotok-ai/costok`.
 *
 * Enforces:
 * 1. Raw JSON float / scientific-notation token rejection (ZERO floats anywhere in data/).
 * 2. Strict schema & pure-BigInt integer validation (zero/negative price rejection, sorted models,
 *    no duplicate `(canonical_model_slug, provider_slug)` pairs, valid URLs & ISO timestamps).
 * 3. Extreme spike guard (>50% price jump or drop vs previous snapshot rejected unless the model
 *    carries an explicit `price_change_override: { reason, approved_by, source_url }` annotation).
 * 4. Historical snapshot immutability check against git history (existing `data/snapshots/*.json`
 *    files may NEVER be modified or deleted; only appending new snapshots is permitted).
 * 5. Deterministic canonical JSON SHA-256 verification against `data/latest.json` and embedded
 *    `src/bundled-snapshot.ts` parity check.
 * 6. Optional `--portok-registry <path>` cross-repo 100% listing consistency check.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";

const MODEL_SLUG_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const PROVIDER_SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const BUNDLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/;
const ISO_UTC_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;
const UNSIGNED_DECIMAL_PATTERN = /^[0-9]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

const MAX_SPIKE_PERCENT_NUM = 50n;
const MAX_SPIKE_PERCENT_DEN = 100n;

function compareUtf16(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function canonicalizeJson(value) {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`Non-integer or unsafe number forbidden in price JSON: ${String(value)}`);
    }
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort(compareUtf16);
    const parts = [];
    for (const k of keys) {
      if (value[k] === undefined) continue;
      parts.push(`${JSON.stringify(k)}:${canonicalizeJson(value[k])}`);
    }
    return `{${parts.join(",")}}`;
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`);
}

export async function computeCanonicalSha256(obj) {
  const canonical = canonicalizeJson(obj);
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonical),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Strips JSON string literals and checks remaining JSON syntax tokens for any
 * floating-point literal (`1.5`) or scientific notation (`1e6`).
 */
export function findRawJsonFloatTokens(rawJsonText) {
  const withoutStrings = rawJsonText.replaceAll(/"(?:\\.|[^"\\])*"/g, '""');
  const matches = withoutStrings.match(/\b\d+(?:\.\d+|e[+-]?\d+)\b/gi);
  return matches ?? [];
}

function isValidHttpsUrl(raw) {
  if (typeof raw !== "string" || raw.length === 0) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && u.hostname.length > 0;
  } catch {
    return false;
  }
}

function isValidIso(raw) {
  if (typeof raw !== "string" || !ISO_UTC_PATTERN.test(raw)) return false;
  return Number.isFinite(Date.parse(raw));
}

function compareModelOrder(a, b) {
  const p = compareUtf16(a.provider_slug, b.provider_slug);
  if (p !== 0) return p;
  return compareUtf16(a.canonical_model_slug, b.canonical_model_slug);
}

export function validateSnapshotSchema(doc, fileLabel) {
  const errors = [];
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) {
    return [`${fileLabel}: root must be a JSON object`];
  }

  if (typeof doc.schema_version !== "string" || !SEMVER_PATTERN.test(doc.schema_version)) {
    errors.push(`${fileLabel}: invalid schema_version (${JSON.stringify(doc.schema_version)})`);
  }
  if (typeof doc.bundle_id !== "string" || !BUNDLE_ID_PATTERN.test(doc.bundle_id)) {
    errors.push(`${fileLabel}: invalid bundle_id (${JSON.stringify(doc.bundle_id)})`);
  }
  if (typeof doc.engine_version !== "string" || !SEMVER_PATTERN.test(doc.engine_version)) {
    errors.push(`${fileLabel}: invalid engine_version (${JSON.stringify(doc.engine_version)})`);
  }
  if (!isValidIso(doc.effective_from_iso)) {
    errors.push(`${fileLabel}: invalid effective_from_iso (${JSON.stringify(doc.effective_from_iso)})`);
  }
  if (doc.currency !== "USD") {
    errors.push(`${fileLabel}: currency must be "USD"`);
  }
  if (doc.unit !== "micro_usd_per_mtok") {
    errors.push(`${fileLabel}: unit must be "micro_usd_per_mtok"`);
  }

  if (!Array.isArray(doc.models) || doc.models.length === 0) {
    errors.push(`${fileLabel}: models must be a non-empty array`);
    return errors;
  }

  const seen = new Set();
  let prev = null;

  for (let i = 0; i < doc.models.length; i += 1) {
    const m = doc.models[i];
    const p = `${fileLabel}: models[${i}]`;
    if (typeof m !== "object" || m === null || Array.isArray(m)) {
      errors.push(`${p}: must be an object`);
      continue;
    }

    if (typeof m.canonical_model_slug !== "string" || !MODEL_SLUG_PATTERN.test(m.canonical_model_slug)) {
      errors.push(`${p}: invalid canonical_model_slug (${JSON.stringify(m.canonical_model_slug)})`);
    }
    if (typeof m.provider_slug !== "string" || !PROVIDER_SLUG_PATTERN.test(m.provider_slug)) {
      errors.push(`${p}: invalid provider_slug (${JSON.stringify(m.provider_slug)})`);
    }

    const pair = `${m.canonical_model_slug}:${m.provider_slug}`;
    if (seen.has(pair)) {
      errors.push(`${p}: duplicate (canonical_model_slug, provider_slug) pair "${pair}"`);
    }
    seen.add(pair);

    if (prev && compareModelOrder(prev, m) > 0) {
      errors.push(
        `${p}: models must be sorted by (provider_slug, canonical_model_slug); "${m.provider_slug}/${m.canonical_model_slug}" came after "${prev.provider_slug}/${prev.canonical_model_slug}"`,
      );
    }
    prev = m;

    const rateFields = [
      { key: "input_micro_usd_per_mtok", allowZero: false },
      { key: "output_micro_usd_per_mtok", allowZero: false },
      { key: "cache_read_micro_usd_per_mtok", allowZero: true },
      { key: "cache_write_5m_micro_usd_per_mtok", allowZero: true, optional: true },
    ];
    const parsedRates = {};

    for (const rf of rateFields) {
      const val = m[rf.key];
      if (val === undefined && rf.optional) {
        parsedRates[rf.key] = 0n;
        continue;
      }
      if (typeof val !== "string" || !UNSIGNED_DECIMAL_PATTERN.test(val)) {
        errors.push(
          `${p}.${rf.key}: must be unsigned decimal integer string (got ${JSON.stringify(val)})`,
        );
        continue;
      }
      const bi = BigInt(val);
      if (!rf.allowZero && bi <= 0n) {
        errors.push(`${p}.${rf.key}: zero or negative price forbidden (got ${val})`);
      }
      if (bi < 0n) {
        errors.push(`${p}.${rf.key}: negative price forbidden (got ${val})`);
      }
      parsedRates[rf.key] = bi;
    }

    if (
      parsedRates.input_micro_usd_per_mtok !== undefined &&
      parsedRates.cache_read_micro_usd_per_mtok !== undefined &&
      parsedRates.cache_read_micro_usd_per_mtok > parsedRates.input_micro_usd_per_mtok
    ) {
      errors.push(
        `${p}: cache_read_micro_usd_per_mtok (${parsedRates.cache_read_micro_usd_per_mtok}) exceeds input_micro_usd_per_mtok (${parsedRates.input_micro_usd_per_mtok})`,
      );
    }

    if (
      typeof m.context_window_tokens !== "number" ||
      !Number.isSafeInteger(m.context_window_tokens) ||
      m.context_window_tokens < 1024
    ) {
      errors.push(`${p}.context_window_tokens: must be safe integer >= 1024`);
    }
    if (
      typeof m.max_output_tokens !== "number" ||
      !Number.isSafeInteger(m.max_output_tokens) ||
      m.max_output_tokens < 1 ||
      (typeof m.context_window_tokens === "number" &&
        m.max_output_tokens > m.context_window_tokens)
    ) {
      errors.push(`${p}.max_output_tokens: must be safe integer in [1, context_window_tokens]`);
    }
    if (typeof m.reasoning_included_in_output !== "boolean") {
      errors.push(`${p}.reasoning_included_in_output: must be boolean`);
    }
    if (
      typeof m.e2_fallback_multiplier_bps !== "number" ||
      !Number.isSafeInteger(m.e2_fallback_multiplier_bps) ||
      m.e2_fallback_multiplier_bps < 10000 ||
      m.e2_fallback_multiplier_bps > 100000
    ) {
      errors.push(`${p}.e2_fallback_multiplier_bps: must be safe integer in [10000, 100000]`);
    }
    if (!isValidIso(m.effective_from_iso)) {
      errors.push(`${p}.effective_from_iso: invalid ISO timestamp`);
    }
    if (!isValidHttpsUrl(m.source_url)) {
      errors.push(`${p}.source_url: must be valid https:// URL`);
    }

    if (m.price_change_override !== undefined) {
      const ov = m.price_change_override;
      if (
        typeof ov !== "object" ||
        ov === null ||
        typeof ov.reason !== "string" ||
        ov.reason.trim().length < 5 ||
        typeof ov.approved_by !== "string" ||
        ov.approved_by.trim().length < 2 ||
        !isValidHttpsUrl(ov.source_url)
      ) {
        errors.push(
          `${p}.price_change_override: requires { reason (>=5 chars), approved_by, source_url (https://) }`,
        );
      }
    }
  }

  return errors;
}

/**
 * Pure-BigInt >50% spike / drop guard between `previousBundle` and `nextBundle`.
 * Rejects any rate change satisfying `|next - prev| * 100 > prev * 50` unless the
 * model entry carries a valid `price_change_override` annotation.
 */
export function validateSpikeGuard(previousBundle, nextBundle) {
  const errors = [];
  const prevByPair = new Map();
  for (const m of previousBundle.models ?? []) {
    prevByPair.set(`${m.canonical_model_slug}:${m.provider_slug}`, m);
  }

  const checkedFields = [
    "input_micro_usd_per_mtok",
    "output_micro_usd_per_mtok",
    "cache_read_micro_usd_per_mtok",
    "cache_write_5m_micro_usd_per_mtok",
  ];

  for (const nextModel of nextBundle.models ?? []) {
    const pair = `${nextModel.canonical_model_slug}:${nextModel.provider_slug}`;
    const prevModel = prevByPair.get(pair);
    if (!prevModel) continue;

    const hasValidOverride =
      typeof nextModel.price_change_override === "object" &&
      nextModel.price_change_override !== null &&
      typeof nextModel.price_change_override.reason === "string" &&
      nextModel.price_change_override.reason.trim().length >= 5 &&
      typeof nextModel.price_change_override.approved_by === "string" &&
      nextModel.price_change_override.approved_by.trim().length >= 2 &&
      isValidHttpsUrl(nextModel.price_change_override.source_url);

    for (const field of checkedFields) {
      const prevRaw = prevModel[field] ?? "0";
      const nextRaw = nextModel[field] ?? "0";
      if (!UNSIGNED_DECIMAL_PATTERN.test(String(prevRaw)) || !UNSIGNED_DECIMAL_PATTERN.test(String(nextRaw))) {
        continue;
      }
      const prevVal = BigInt(prevRaw);
      const nextVal = BigInt(nextRaw);
      if (prevVal === nextVal) continue;

      let exceedsThreshold = false;
      if (prevVal === 0n && nextVal > 0n) {
        exceedsThreshold = true;
      } else if (prevVal > 0n) {
        const diff = nextVal >= prevVal ? nextVal - prevVal : prevVal - nextVal;
        exceedsThreshold = diff * MAX_SPIKE_PERCENT_DEN > prevVal * MAX_SPIKE_PERCENT_NUM;
      }

      if (exceedsThreshold && !hasValidOverride) {
        errors.push(
          `Extreme price spike guard (>50%) triggered for ${pair}.${field}: ${prevVal.toString(10)} -> ${nextVal.toString(10)}. Add explicit price_change_override { reason, approved_by, source_url } to approve.`,
        );
      }
    }
  }

  return errors;
}

/**
 * Verifies historical immutability of committed `data/snapshots/*.json` files against `baseRef`.
 * Any modification or deletion of an already-committed snapshot fails closed.
 */
export function checkHistoricalSnapshotImmutability(repoDir, baseRef = "HEAD") {
  const errors = [];
  let resolvedRef = null;
  try {
    resolvedRef = execFileSync("git", ["-C", repoDir, "rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    // No commits yet (initial repo initialization); nothing historical to compare against.
    return errors;
  }

  if (!resolvedRef) return errors;

  let trackedFiles = [];
  try {
    const out = execFileSync(
      "git",
      ["-C", repoDir, "ls-tree", "-r", "--name-only", resolvedRef, "--", "data/snapshots"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    trackedFiles = out ? out.split("\n").filter((f) => f.endsWith(".json")) : [];
  } catch {
    return errors;
  }

  for (const relPath of trackedFiles) {
    const diskPath = join(repoDir, relPath);
    if (!existsSync(diskPath)) {
      errors.push(`Historical snapshot immutability violation: committed file "${relPath}" was deleted`);
      continue;
    }
    const committedContent = execFileSync("git", ["-C", repoDir, "show", `${resolvedRef}:${relPath}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const currentContent = readFileSync(diskPath, "utf8");
    if (committedContent !== currentContent) {
      errors.push(
        `Historical snapshot immutability violation: committed file "${relPath}" was modified; append a new versioned snapshot instead`,
      );
    }
  }

  return errors;
}

/**
 * Cross-repo listing consistency gate: asserts 100% set equality of
 * `(canonical_model_slug, provider_slug)` pairs between `costok` and `portok`.
 */
export function checkCrossRepoParity(costokBundle, portokRegistryPath) {
  const errors = [];
  const resolved = resolve(portokRegistryPath);
  if (!existsSync(resolved)) {
    return [`--portok-registry path does not exist: ${resolved}`];
  }

  let rawDoc = JSON.parse(readFileSync(resolved, "utf8"));
  // Support passing either a direct snapshot JSON or `data/latest.json` pointing to a snapshot.
  if (!Array.isArray(rawDoc.models) && !Array.isArray(rawDoc.entries) && typeof rawDoc.snapshot_path === "string") {
    const candidateFromData = resolve(dirname(resolved), "..", rawDoc.snapshot_path);
    const candidateFromSame = resolve(dirname(resolved), rawDoc.snapshot_path);
    const target = existsSync(candidateFromData) ? candidateFromData : candidateFromSame;
    if (!existsSync(target)) {
      return [`portok latest.json references missing snapshot_path "${rawDoc.snapshot_path}"`];
    }
    rawDoc = JSON.parse(readFileSync(target, "utf8"));
  }

  const portokEntries = rawDoc.models ?? rawDoc.entries;
  if (!Array.isArray(portokEntries) || portokEntries.length === 0) {
    return [`portok registry at ${resolved} has no models/entries array`];
  }

  const costokSet = new Set(
    costokBundle.models.map((m) => `${m.canonical_model_slug}:${m.provider_slug}`),
  );
  const portokSet = new Set(
    portokEntries.map((m) => `${m.canonical_model_slug}:${m.provider_slug}`),
  );

  for (const pair of costokSet) {
    if (!portokSet.has(pair)) {
      errors.push(`Cross-repo mismatch: pair "${pair}" exists in costok but is missing in portok`);
    }
  }
  for (const pair of portokSet) {
    if (!costokSet.has(pair)) {
      errors.push(`Cross-repo mismatch: pair "${pair}" exists in portok but is missing in costok`);
    }
  }

  return errors;
}

export async function validatePriceRepository(options = {}) {
  const repoDir = resolve(options.repoDir ?? new URL("..", import.meta.url).pathname);
  const errors = [];

  const snapshotsDir = join(repoDir, "data", "snapshots");
  const latestPath = join(repoDir, "data", "latest.json");

  if (!existsSync(snapshotsDir)) {
    return { ok: false, errors: [`Missing snapshots directory: ${snapshotsDir}`], latestHash: null };
  }
  if (!existsSync(latestPath)) {
    return { ok: false, errors: [`Missing latest index file: ${latestPath}`], latestHash: null };
  }

  const snapshotFiles = readdirSync(snapshotsDir)
    .filter((name) => name.endsWith(".json"))
    .sort(compareUtf16);

  if (snapshotFiles.length === 0) {
    return { ok: false, errors: ["No snapshot JSON files found in data/snapshots/"], latestHash: null };
  }

  const parsedSnapshots = new Map();

  // Validate every snapshot file (raw float scan + schema + canonical hash).
  for (const fileName of snapshotFiles) {
    const relPath = `data/snapshots/${fileName}`;
    const fullPath = join(snapshotsDir, fileName);
    const raw = readFileSync(fullPath, "utf8");

    const floats = findRawJsonFloatTokens(raw);
    if (floats.length > 0) {
      errors.push(`${relPath}: raw float/scientific token(s) forbidden: ${floats.join(", ")}`);
    }

    let doc;
    try {
      doc = JSON.parse(raw);
    } catch (err) {
      errors.push(`${relPath}: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    errors.push(...validateSnapshotSchema(doc, relPath));
    const expectedBundleId = fileName.replace(/\.json$/, "");
    if (doc.bundle_id !== expectedBundleId) {
      errors.push(`${relPath}: bundle_id "${doc.bundle_id}" must match filename "${expectedBundleId}"`);
    }

    parsedSnapshots.set(relPath, doc);
  }

  // Validate data/latest.json
  const latestRaw = readFileSync(latestPath, "utf8");
  const latestFloats = findRawJsonFloatTokens(latestRaw);
  if (latestFloats.length > 0) {
    errors.push(`data/latest.json: raw float/scientific token(s) forbidden: ${latestFloats.join(", ")}`);
  }

  let latest;
  try {
    latest = JSON.parse(latestRaw);
  } catch (err) {
    errors.push(`data/latest.json: invalid JSON (${err instanceof Error ? err.message : String(err)})`);
    return { ok: false, errors, latestHash: null };
  }

  const latestSnap = parsedSnapshots.get(latest.snapshot_path);
  let computedLatestHash = null;
  if (!latestSnap) {
    errors.push(`data/latest.json: snapshot_path "${latest.snapshot_path}" not found in data/snapshots/`);
  } else {
    try {
      computedLatestHash = await computeCanonicalSha256(latestSnap);
    } catch (err) {
      errors.push(
        `data/latest.json: unable to compute canonical sha256 (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (typeof latest.sha256 !== "string" || !SHA256_HEX_PATTERN.test(latest.sha256)) {
      errors.push(`data/latest.json: sha256 must be 64-char lowercase hex`);
    } else if (computedLatestHash !== null && latest.sha256 !== computedLatestHash) {
      errors.push(
        `data/latest.json: sha256 mismatch (latest.json=${latest.sha256} vs computed=${computedLatestHash})`,
      );
    }
    if (latest.bundle_id !== latestSnap.bundle_id) {
      errors.push(
        `data/latest.json: bundle_id "${latest.bundle_id}" does not match snapshot bundle_id "${latestSnap.bundle_id}"`,
      );
    }
    if (latest.model_count !== latestSnap.models.length) {
      errors.push(
        `data/latest.json: model_count (${latest.model_count}) does not match snapshot models.length (${latestSnap.models.length})`,
      );
    }
  }

  // Spike guard: compare against explicit --previous-snapshot or chronologically previous snapshot.
  if (latestSnap) {
    let prevSnap = null;
    if (options.previousSnapshotPath) {
      prevSnap = JSON.parse(readFileSync(resolve(options.previousSnapshotPath), "utf8"));
    } else if (snapshotFiles.length >= 2) {
      const latestIdx = snapshotFiles.indexOf(latest.snapshot_path.replace(/^data\/snapshots\//, ""));
      const prevIdx = latestIdx > 0 ? latestIdx - 1 : snapshotFiles.length - 2;
      prevSnap = parsedSnapshots.get(`data/snapshots/${snapshotFiles[prevIdx]}`);
    }
    if (prevSnap) {
      errors.push(...validateSpikeGuard(prevSnap, latestSnap));
    }
  }

  // Historical snapshot immutability check against git history.
  if (!options.skipGit) {
    errors.push(...checkHistoricalSnapshotImmutability(repoDir, options.baseRef ?? "HEAD"));
  }

  // Embedded TS snapshot parity check (when src/bundled-snapshot.ts exists).
  const bundledTsPath = join(repoDir, "src", "bundled-snapshot.ts");
  if (existsSync(bundledTsPath) && computedLatestHash !== null) {
    const bundledTs = readFileSync(bundledTsPath, "utf8");
    if (!bundledTs.includes(computedLatestHash)) {
      errors.push(
        `src/bundled-snapshot.ts: BUNDLED_ALPHA_PRICE_HASH does not contain latest SHA-256 ${computedLatestHash}`,
      );
    }
  }

  // Cross-repo parity check with portok if --portok-registry was provided.
  if (options.portokRegistryPath && latestSnap) {
    errors.push(...checkCrossRepoParity(latestSnap, options.portokRegistryPath));
  }

  return {
    ok: errors.length === 0,
    errors,
    latestHash: computedLatestHash,
    snapshotCount: snapshotFiles.length,
    modelCount: latestSnap?.models?.length ?? 0,
  };
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) {
      opts.repoDir = argv[++i];
    } else if (arg === "--previous-snapshot" && argv[i + 1]) {
      opts.previousSnapshotPath = argv[++i];
    } else if (arg === "--portok-registry" && argv[i + 1]) {
      opts.portokRegistryPath = argv[++i];
    } else if (arg === "--base-ref" && argv[i + 1]) {
      opts.baseRef = argv[++i];
    } else if (arg === "--skip-git") {
      opts.skipGit = true;
    }
  }
  return opts;
}

const isDirectEntry =
  typeof process.argv[1] === "string" && process.argv[1].endsWith("validate-prices.mjs");

if (isDirectEntry) {
  const opts = parseArgs(process.argv.slice(2));
  validatePriceRepository(opts).then(
    (res) => {
      if (!res.ok) {
        for (const err of res.errors) {
          process.stderr.write(`ERROR: ${err}\n`);
        }
        process.exit(1);
      }
      process.stdout.write(
        `OK: costok price table validation passed (${res.snapshotCount} snapshot(s), ${res.modelCount} models, sha256=${res.latestHash}).\n`,
      );
    },
    (err) => {
      process.stderr.write(`FATAL: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
