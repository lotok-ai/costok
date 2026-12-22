export function canonicalizeJson(value: unknown): string;
export function computeCanonicalSha256(obj: unknown): Promise<string>;
export function findRawJsonFloatTokens(rawJsonText: string): string[];
export function validateSnapshotSchema(doc: unknown, fileLabel: string): string[];
export function validateSpikeGuard(previousBundle: unknown, nextBundle: unknown): string[];
export function checkHistoricalSnapshotImmutability(repoDir: string, baseRef?: string): string[];
export function checkCrossRepoParity(costokBundle: unknown, portokRegistryPath: string): string[];
export function validatePriceRepository(options?: {
  repoDir?: string;
  previousSnapshotPath?: string;
  portokRegistryPath?: string;
  baseRef?: string;
  skipGit?: boolean;
}): Promise<{
  ok: boolean;
  errors: string[];
  latestHash: string | null;
  snapshotCount?: number;
  modelCount?: number;
}>;
