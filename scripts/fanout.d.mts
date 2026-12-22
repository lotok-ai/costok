export function runFanout(options?: {
  repoDir?: string;
  execute?: boolean;
  allowUnconfiguredLdo?: boolean;
  targetEnv?: string;
  env?: Record<string, string | undefined>;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  publicOrigin?: string;
  graceWindowMinutes?: number;
  snapshotPath?: string;
  manifestOut?: string;
}): Promise<{
  manifest: {
    schema_version: string;
    environment: string;
    package_name: string;
    package_version: string;
    bundle_id: string;
    engine_version: string;
    effective_from_iso: string;
    sha256: string;
    canonical_bytes: number;
    model_count: number;
    targets: Record<string, { status?: string; [key: string]: unknown }>;
  };
  canonicalBundleJson: string;
  sha256: string;
  manifestPath: string;
}>;
