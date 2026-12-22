/**
 * Pure-BigInt Rule ① cumulative `floor` settlement delta (`architecture.md` ADR-3 §2).
 *
 *   Δ_k = floor((T_k * used_new) / size_micro) - released_k
 *
 * Eliminates both micro-call fee evasion (e.g. 102,040 × $0.000098 calls) and
 * round-half-up escrow underflow, handling arbitrary-precision `T_k * used_new >= 10^20`
 * without overflowing JS `Number.MAX_SAFE_INTEGER` (9e15) or SQLite `INT64_MAX` (9.22e18).
 */

import { mulDivFloor, parseNonNegativeBigInt, parsePositiveBigInt } from "./bigint-math.js";
import type { IntegerInput, PrimaryEscrowPools, PrimaryEscrowReleaseDelta } from "./types.js";

/**
 * Computes exact Rule ① cumulative floor delta:
 * `floor((totalPoolMicroUsd * newUsedMicroCredits) / lotSizeMicroCredits) - alreadyReleasedMicroUsd`.
 */
export function computeCumulativeFloorDelta(
  totalPoolMicroUsd: IntegerInput,
  newUsedMicroCredits: IntegerInput,
  lotSizeMicroCredits: IntegerInput,
  alreadyReleasedMicroUsd: IntegerInput,
): bigint {
  const totalPool = parseNonNegativeBigInt(totalPoolMicroUsd, "totalPoolMicroUsd");
  const lotSize = parsePositiveBigInt(lotSizeMicroCredits, "lotSizeMicroCredits");
  const newUsed = parseNonNegativeBigInt(newUsedMicroCredits, "newUsedMicroCredits");
  const alreadyReleased = parseNonNegativeBigInt(
    alreadyReleasedMicroUsd,
    "alreadyReleasedMicroUsd",
  );

  if (newUsed > lotSize) {
    throw new RangeError(
      `newUsedMicroCredits (${newUsed.toString(10)}) cannot exceed lotSizeMicroCredits (${lotSize.toString(10)})`,
    );
  }
  if (alreadyReleased > totalPool) {
    throw new RangeError(
      `alreadyReleasedMicroUsd (${alreadyReleased.toString(10)}) cannot exceed totalPoolMicroUsd (${totalPool.toString(10)})`,
    );
  }

  const targetReleased = mulDivFloor(totalPool, newUsed, lotSize);
  const delta = targetReleased - alreadyReleased;
  if (delta < 0n) {
    throw new RangeError(
      `Cumulative floor target (${targetReleased.toString(10)}) regressed below alreadyReleased (${alreadyReleased.toString(10)})`,
    );
  }
  return delta;
}

/**
 * Computes synchronized cumulative-floor release deltas across all three Alpha primary
 * escrow sub-pools (`ESCROW_PRINCIPAL`, `ESCROW_FEE_BUYER`, `ESCROW_FEE_SELLER`).
 */
export function settlePrimaryEscrowStep(
  pools: PrimaryEscrowPools,
  alreadyReleased: PrimaryEscrowPools,
  newUsedMicroCredits: IntegerInput,
  lotSizeMicroCredits: IntegerInput,
): PrimaryEscrowReleaseDelta {
  const deltaPrincipalMicroUsd = computeCumulativeFloorDelta(
    pools.principalMicroUsd,
    newUsedMicroCredits,
    lotSizeMicroCredits,
    alreadyReleased.principalMicroUsd,
  );
  const deltaFeeBuyerMicroUsd = computeCumulativeFloorDelta(
    pools.feeBuyerMicroUsd,
    newUsedMicroCredits,
    lotSizeMicroCredits,
    alreadyReleased.feeBuyerMicroUsd,
  );
  const deltaFeeSellerMicroUsd = computeCumulativeFloorDelta(
    pools.feeSellerMicroUsd,
    newUsedMicroCredits,
    lotSizeMicroCredits,
    alreadyReleased.feeSellerMicroUsd,
  );

  const nextReleased: PrimaryEscrowPools = {
    principalMicroUsd: alreadyReleased.principalMicroUsd + deltaPrincipalMicroUsd,
    feeBuyerMicroUsd: alreadyReleased.feeBuyerMicroUsd + deltaFeeBuyerMicroUsd,
    feeSellerMicroUsd: alreadyReleased.feeSellerMicroUsd + deltaFeeSellerMicroUsd,
  };

  return {
    deltaPrincipalMicroUsd,
    deltaFeeBuyerMicroUsd,
    deltaFeeSellerMicroUsd,
    totalReleasedDeltaMicroUsd:
      deltaPrincipalMicroUsd + deltaFeeBuyerMicroUsd + deltaFeeSellerMicroUsd,
    nextReleased,
  };
}
