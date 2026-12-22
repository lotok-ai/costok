#!/usr/bin/env node
/**
 * `costok` — Offline receipt verification & BigInt micro-USD billing CLI.
 *
 * Allows any buyer to independently verify a lotok receipt JSON against a versioned
 * official price bundle JSON and/or pinned SHA-256 hash without trusting any online API.
 */

import { readFileSync } from "node:fs";
import process from "node:process";
import { calculateUsageBreakdown } from "./billing.js";
import { requireModelPricing, validatePriceBundle } from "./bundle.js";
import { BUNDLED_ALPHA_PRICE_BUNDLE, BUNDLED_ALPHA_PRICE_HASH } from "./bundled-snapshot.js";
import { computePriceBundleSha256 } from "./hash.js";
import type { PriceBundle, ReceiptPayload } from "./types.js";
import { verifyReceipt } from "./verify.js";

const CLI_VERSION = "0.1.0";

const HELP_TEXT = `costok v${CLI_VERSION} — Offline Pure-BigInt LLM Receipt Verification CLI

Usage:
  costok verify --receipt <path> [--bundle <path>] [--hash <sha256>] [--json]
  costok hash <snapshot.json>
  costok calc --model <slug> --provider <slug> --input <tokens> --output <tokens>
              [--reasoning <tokens>] [--cache-read <tokens>] [--cache-write <tokens>]
              [--input-includes-cached] [--bundle <path>] [--json]
  costok models [--bundle <path>] [--json]
  costok --help | --version

Examples:
  costok verify --receipt receipt.json --hash ${BUNDLED_ALPHA_PRICE_HASH}
  costok verify --receipt receipt.json --bundle data/snapshots/2026-12-22-alpha-v1.json
  costok hash data/snapshots/2026-12-22-alpha-v1.json
  costok calc --model gpt-4o --provider openai --input 1000 --output 500
`;

interface ParsedArgs {
  readonly command: string | undefined;
  readonly positionals: readonly string[];
  readonly flags: ReadonlyMap<string, string | boolean>;
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      flags.set("help", true);
    } else if (arg === "--version" || arg === "-v") {
      flags.set("version", true);
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags.set(key, next);
          i += 1;
        } else {
          flags.set(key, true);
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return {
    command: positionals[0],
    positionals: positionals.slice(1),
    flags,
  };
}

function getStringFlag(flags: ReadonlyMap<string, string | boolean>, name: string): string | undefined {
  const val = flags.get(name);
  return typeof val === "string" ? val : undefined;
}

function loadBundle(bundlePath: string | undefined): PriceBundle {
  if (!bundlePath) {
    return BUNDLED_ALPHA_PRICE_BUNDLE;
  }
  const raw = readFileSync(bundlePath, "utf8");
  return validatePriceBundle(JSON.parse(raw));
}

function serializeBigIntJson(value: unknown): string {
  return JSON.stringify(
    value,
    (_key, val: unknown) => (typeof val === "bigint" ? val.toString(10) : val),
    2,
  );
}

export async function runCli(
  argv: readonly string[],
  io: {
    readonly stdout: (text: string) => void;
    readonly stderr: (text: string) => void;
  } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
): Promise<number> {
  try {
    const parsed = parseCliArgs(argv);

    if (parsed.flags.get("version") === true) {
      io.stdout(`costok ${CLI_VERSION}\n`);
      return 0;
    }
    if (parsed.flags.get("help") === true || !parsed.command) {
      io.stdout(HELP_TEXT);
      return 0;
    }

    const asJson = parsed.flags.get("json") === true;

    if (parsed.command === "verify") {
      const receiptPath = getStringFlag(parsed.flags, "receipt") ?? parsed.positionals[0];
      if (!receiptPath) {
        io.stderr("ERROR: verify requires --receipt <path>\n");
        return 2;
      }
      const bundlePath = getStringFlag(parsed.flags, "bundle");
      const expectedHash = getStringFlag(parsed.flags, "hash");

      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as ReceiptPayload;
      const bundle = loadBundle(bundlePath);
      const result = await verifyReceipt(receipt, bundle, { expectedHash });

      if (asJson) {
        io.stdout(`${serializeBigIntJson(result)}\n`);
      } else if (result.ok) {
        io.stdout(
          `OK: receipt verified (${result.canonical_model_slug}:${result.provider_slug})\n` +
            `  price_hash:            ${result.computed_price_hash}\n` +
            `  expected_micro_usd:    ${result.expected_micro_credits?.toString(10) ?? "null"}\n` +
            `  reported_micro_usd:    ${result.reported_micro_credits?.toString(10) ?? "null"}\n` +
            `  delta_micro_usd:       ${result.delta_micro_credits?.toString(10) ?? "null"}\n`,
        );
      } else {
        io.stderr(
          `FAIL: receipt verification failed (${result.canonical_model_slug}:${result.provider_slug})\n` +
            `  computed_price_hash:   ${result.computed_price_hash}\n` +
            `  receipt_price_hash:    ${result.receipt_price_hash}\n` +
            result.errors.map((e) => `  - ${e}`).join("\n") +
            "\n",
        );
      }
      return result.ok ? 0 : 1;
    }

    if (parsed.command === "hash") {
      const snapshotPath = getStringFlag(parsed.flags, "bundle") ?? parsed.positionals[0];
      const bundle = loadBundle(snapshotPath);
      const hash = await computePriceBundleSha256(bundle);
      if (asJson) {
        io.stdout(
          `${JSON.stringify({ bundle_id: bundle.bundle_id, sha256: hash, model_count: bundle.models.length }, null, 2)}\n`,
        );
      } else {
        io.stdout(`${hash}\n`);
      }
      return 0;
    }

    if (parsed.command === "calc") {
      const model = getStringFlag(parsed.flags, "model");
      const provider = getStringFlag(parsed.flags, "provider");
      const input = getStringFlag(parsed.flags, "input") ?? "0";
      const output = getStringFlag(parsed.flags, "output") ?? "0";
      const reasoning = getStringFlag(parsed.flags, "reasoning") ?? "0";
      const cacheRead = getStringFlag(parsed.flags, "cache-read") ?? "0";
      const cacheWrite = getStringFlag(parsed.flags, "cache-write") ?? "0";
      const inputIncludesCached = parsed.flags.get("input-includes-cached") === true;

      if (!model || !provider) {
        io.stderr("ERROR: calc requires --model <slug> and --provider <slug>\n");
        return 2;
      }

      const bundle = loadBundle(getStringFlag(parsed.flags, "bundle"));
      const pricing = requireModelPricing(bundle, model, provider);
      const breakdown = calculateUsageBreakdown(
        {
          input_tokens: input,
          output_tokens: output,
          reasoning_tokens: reasoning,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          input_tokens_include_cached: inputIncludesCached,
        },
        pricing,
      );
      const bundleHash = await computePriceBundleSha256(bundle);

      if (asJson) {
        io.stdout(
          `${serializeBigIntJson({
            canonical_model_slug: model,
            provider_slug: provider,
            price_hash: bundleHash,
            breakdown,
          })}\n`,
        );
      } else {
        io.stdout(
          `${model}:${provider} -> ${breakdown.total_micro_credits.toString(10)} micro_usd (bundle ${bundleHash})\n`,
        );
      }
      return 0;
    }

    if (parsed.command === "models") {
      const bundle = loadBundle(getStringFlag(parsed.flags, "bundle"));
      if (asJson) {
        io.stdout(`${JSON.stringify(bundle.models, null, 2)}\n`);
      } else {
        for (const m of bundle.models) {
          io.stdout(
            `${m.provider_slug.padEnd(10)} ${m.canonical_model_slug.padEnd(22)} in=${m.input_micro_usd_per_mtok} out=${m.output_micro_usd_per_mtok} cache_r=${m.cache_read_micro_usd_per_mtok} ctx=${String(m.context_window_tokens)} max_out=${String(m.max_output_tokens)}\n`,
          );
        }
      }
      return 0;
    }

    io.stderr(`ERROR: Unknown command "${parsed.command}". Run "costok --help".\n`);
    return 2;
  } catch (err) {
    io.stderr(`ERROR: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/cli.js") ||
    process.argv[1].endsWith("\\cli.js") ||
    process.argv[1].endsWith("/costok"));

if (isDirectEntry) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`FATAL: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
