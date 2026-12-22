import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const rootDir = new URL("..", import.meta.url).pathname;
const srcDir = join(rootDir, "src");
const pkgPath = join(rootDir, "package.json");

function collectTsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      results.push(...collectTsFiles(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      results.push(full);
    }
  }
  return results;
}

function stripCommentsAndStrings(source) {
  // Single left-to-right lexical pass so `//` inside URL strings (e.g. `"https://..."`)
  // is consumed as a string literal rather than a line comment.
  return source.replaceAll(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (match) => (match.startsWith("/") ? "" : '""'),
  );
}

const violations = [];

// 1. Enforce ZERO runtime third-party dependencies in package.json.
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
if (runtimeDeps.length > 0) {
  violations.push(
    `package.json: runtime dependencies MUST be empty (found: ${runtimeDeps.join(", ")})`,
  );
}

// Enforce exact devDependency versions (no ^ or ~ ranges).
for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
  if (typeof version !== "string" || /^[~^><=*]/.test(version.trim())) {
    violations.push(
      `package.json: devDependency "${name}" must be pinned to an exact version (got "${String(version)}")`,
    );
  }
}

// 2. Enforce pure-BigInt (ZERO floats) and Web-Standard library purity across src/.
const files = collectTsFiles(srcDir);
for (const file of files) {
  const raw = readFileSync(file, "utf8");
  const cleaned = stripCommentsAndStrings(raw);
  const name = basename(file);

  if (/(?:\b\d+\.\d+|\.\d+)\b/.test(cleaned)) {
    violations.push(`${file}: floating-point literal forbidden in @lotok-ai/costok src/`);
  }
  if (/\b\d+e[+-]?\d+\b/i.test(cleaned)) {
    violations.push(`${file}: scientific-notation float literal forbidden in @lotok-ai/costok src/`);
  }
  if (/\bMath\b/.test(cleaned)) {
    violations.push(`${file}: Math.* forbidden in @lotok-ai/costok src/`);
  }
  if (/\bparseFloat\b/.test(cleaned)) {
    violations.push(`${file}: parseFloat forbidden in @lotok-ai/costok src/`);
  }
  if (/\bFloat(32|64)Array\b/.test(cleaned)) {
    violations.push(`${file}: Float32Array/Float64Array forbidden in @lotok-ai/costok src/`);
  }

  // Enforce zero external imports across src/, and zero node:* imports in library modules (cli.ts excepted).
  const importMatches = raw.matchAll(
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g,
  );
  for (const match of importMatches) {
    const specifier = match[1];
    if (!specifier) continue;
    if (specifier.startsWith("./") || specifier.startsWith("../")) {
      continue;
    }
    if (specifier.startsWith("node:")) {
      if (name !== "cli.ts") {
        violations.push(
          `${file}: Node built-in import "${specifier}" forbidden in runtime-agnostic library module (only allowed in cli.ts)`,
        );
      }
      continue;
    }
    violations.push(
      `${file}: third-party runtime import "${specifier}" forbidden in @lotok-ai/costok`,
    );
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    process.stderr.write(`ERROR: ${v}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `OK: @lotok-ai/costok pure-BigInt & zero-runtime-deps guard passed (${files.length} source files).\n`,
);
