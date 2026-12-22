/**
 * Deterministic Canonical JSON serializer for `costok` price bundles.
 *
 * Guarantees identical UTF-8 output across Cloudflare Workers, Node.js, Bun, and Deno:
 * - Object keys are recursively sorted lexicographically by UTF-16 code unit (matches RFC 8785 for ASCII keys).
 * - Compact formatting: zero extra whitespace, zero trailing newline.
 * - Strictly rejects `undefined`, `NaN`, `Infinity`, `-Infinity`, `bigint`, functions, symbols, and cycles.
 * - Optional `strictIntegers` mode rejects non-integer JS numbers (zero floats allowed).
 */

export interface CanonicalizeJsonOptions {
  /** Reject any non-integer JS `number` (default: `true` for price tables). */
  readonly strictIntegers?: boolean;
}

function compareUtf16CodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

function serializeValue(
  value: unknown,
  strictIntegers: boolean,
  seen: Set<object>,
): string {
  if (value === null) {
    return "null";
  }

  const kind = typeof value;
  if (kind === "boolean") {
    return value ? "true" : "false";
  }
  if (kind === "string") {
    return JSON.stringify(value);
  }
  if (kind === "number") {
    const num = value as number;
    if (!Number.isFinite(num)) {
      throw new TypeError(`Cannot canonicalize non-finite number: ${String(num)}`);
    }
    if (strictIntegers && !Number.isSafeInteger(num)) {
      throw new TypeError(
        `Floating-point or unsafe integer number forbidden in canonical price JSON: ${String(num)}`,
      );
    }
    // Normalize -0 to 0.
    return Object.is(num, -0) ? "0" : String(num);
  }
  if (kind === "bigint") {
    throw new TypeError(
      "Cannot canonicalize raw BigInt directly; serialize micro-USD values as decimal strings",
    );
  }
  if (kind !== "object") {
    throw new TypeError(`Unsupported value type in canonical JSON: ${kind}`);
  }

  const obj = value as object;
  if (seen.has(obj)) {
    throw new TypeError("Circular reference detected in canonicalizeJson");
  }
  seen.add(obj);

  try {
    if (Array.isArray(obj)) {
      const items: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        const elem = obj[i];
        if (elem === undefined) {
          throw new TypeError(`Array contains undefined at index ${String(i)}`);
        }
        items.push(serializeValue(elem, strictIntegers, seen));
      }
      return `[${items.join(",")}]`;
    }

    const record = obj as Record<string, unknown>;
    const keys = Object.keys(record).sort(compareUtf16CodeUnits);
    const entries: string[] = [];
    for (const key of keys) {
      const propVal = record[key];
      if (propVal === undefined) {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${serializeValue(propVal, strictIntegers, seen)}`);
    }
    return `{${entries.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}

/**
 * Serializes a JSON-compatible value into deterministic, compact, key-sorted Canonical JSON.
 */
export function canonicalizeJson(
  value: unknown,
  options?: CanonicalizeJsonOptions,
): string {
  if (value === undefined) {
    throw new TypeError("Cannot canonicalize undefined root value");
  }
  const strictIntegers = options?.strictIntegers ?? true;
  return serializeValue(value, strictIntegers, new Set<object>());
}
