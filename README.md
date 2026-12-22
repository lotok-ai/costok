# `@lotok-ai/costok`

**Git-SSOT versioned official LLM price table & pure-`BigInt` micro-USD billing engine for [lotok](https://lotok.ai).**

- **100% Pure `BigInt` (`1 USD = 1_000_000 micro_usd`)**: Zero floating-point arithmetic anywhere in `src/` (enforced statically by `scripts/check-pure-bigint.mjs`), eliminating rounding drift, micro-call fee evasion, and `Number.MAX_SAFE_INTEGER` / SQLite `INT64_MAX` overflow on `$10,000+` (`10^20` intermediate product) lots.
- **Zero Runtime Dependencies & Universal Web Standard Crypto**: Uses only `globalThis.crypto.subtle` (`SHA-256`) and standard JS primitives — runs identically in **Cloudflare Workers**, **Node.js LTS**, **Bun**, and **Deno**.
- **Immutable Canonical JSON + SHA-256 SSOT**: Every snapshot in `data/snapshots/` is immutable once committed, validated by GitOps anti-poisoning CI (`scripts/validate-prices.mjs`), cross-checked against [`lotok-ai/portok`](https://github.com/lotok-ai/portok), and fanned out from one exact Canonical JSON + SHA-256 artifact to 4 targets (`ClearinghouseLedgerDO`, `KV_GATEWAY`, public read-only R2 `prices.lotok.ai`, and GitHub/npm OIDC).
- **Offline Receipt Verification CLI**: Buyers can independently verify any lotok receipt (`CON-02-01-02`) offline with `costok verify`.

> **Honest Open-Core Proof Boundary**: Open-sourcing `costok` proves that official list prices, unit conversions, pre-freeze bounds, E2 fallback rules, and cumulative-floor escrow arithmetic are 100% transparent and independently reproducible offline. It does not by itself prove upstream model identity, which is enforced separately by `portok` mappings, hardcoded official FQDN allowlists, and `lotok-core` Zero-Plaintext-Egress custody.

---

## Alpha Coverage (22 Canonical Pairs × 6 Native Providers)

| Provider (`provider_slug`) | Canonical Models (`canonical_model_slug`) |
| --- | --- |
| `openai` | `gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini`, `o3`, `o4-mini`, `gpt-5`, `gpt-5-mini` |
| `anthropic` | `claude-sonnet-4-5`, `claude-opus-4-1`, `claude-sonnet-4`, `claude-haiku-3-5` |
| `deepseek` | `deepseek-chat`, `deepseek-reasoner`, `deepseek-v4.1-flash` |
| `glm` | `glm-4.5`, `glm-4.5-air`, `glm-4.6` |
| `kimi` | `kimi-k2`, `kimi-k2-thinking` |
| `minimax` | `minimax-m1`, `minimax-m2` |

---

## Quick Start

```ts
import {
  BUNDLED_ALPHA_PRICE_BUNDLE,
  BUNDLED_ALPHA_PRICE_HASH,
  calculateUsageMicroCredits,
  computeCumulativeFloorDelta,
  computeMinPreFreezeFloorMicroCredits,
  computePriceBundleSha256,
  estimateE2FallbackMicroCredits,
  estimatePreFreezeMaxMicroCredits,
  requireModelPricing,
} from "@lotok-ai/costok";

const pricing = requireModelPricing(BUNDLED_ALPHA_PRICE_BUNDLE, "claude-sonnet-4-5", "anthropic");

// 1. Exact BigInt usage billing (rounded UP to micro-USD)
const actualMicroUsd = calculateUsageMicroCredits(
  {
    input_tokens: 1_500n,
    output_tokens: 600n,
    cache_read_input_tokens: 4_000n,
    cache_creation_input_tokens: 500n,
  },
  pricing,
);

// 2. Authoritative ADR-3 §4 pre-freeze upper bound (defaults to model max_output_tokens)
const preFreezeMax = estimatePreFreezeMaxMicroCredits(
  { textBytes: 12_000n, mediaBase64Bytes: 0n },
  pricing,
  2_048n,
);

// 3. Model-price-aware P1-9 minimum payload floor for lotok-core
const minFloor = computeMinPreFreezeFloorMicroCredits(12_500n, pricing);

// 4. Zero-vocab deterministic E2 disconnect fallback
const e2Estimate = estimateE2FallbackMicroCredits({ textBytes: 12_000n }, 1_800n, pricing);

// 5. Rule ① cumulative floor delta (exact for 10^20+ intermediate products)
const delta = computeCumulativeFloorDelta(49_000_000n, 20_000_000n, 100_000_000n, 0n);

// 6. Verify bundle integrity via Web Standard crypto.subtle
const hash = await computePriceBundleSha256(BUNDLED_ALPHA_PRICE_BUNDLE);
console.assert(hash === BUNDLED_ALPHA_PRICE_HASH);
```

---

## Offline Verification CLI (`costok`)

```bash
# Verify a buyer receipt JSON against the bundled snapshot + pinned SHA-256 hash
npx costok verify --receipt receipt.json --hash <sha256>

# Verify against an explicit snapshot downloaded from https://prices.lotok.ai/v1/by-hash/<sha256>.json
npx costok verify --receipt receipt.json --bundle 2026-12-22-alpha-v1.json --json

# Compute canonical SHA-256 of any snapshot JSON
npx costok hash data/snapshots/2026-12-22-alpha-v1.json

# Instant offline BigInt micro-USD calculation
npx costok calc --model gpt-4o --provider openai --input 1000 --output 500
```

---

## GitOps Validation & 4-Target Fanout

```bash
# Run pure-BigInt & zero-runtime-deps static check
pnpm run check:bigint

# Validate price tables, anti-poisoning (>50% spike guard), historical immutability & SHA-256
pnpm run validate:prices

# Cross-repo listing parity check against lotok-ai/portok
node scripts/validate-prices.mjs --portok-registry ../portok/data/snapshots/2026-12-22-alpha-v1.json

# Dry-run 4-target fanout (LDO price_versions, KV_GATEWAY, public R2, release manifest)
pnpm run fanout:dry-run
```

---

## License

MIT © 2026 lotok-ai
