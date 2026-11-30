// Canonical JSON: recursively sort object keys, compact separators, UTF-8.
// Arrays preserve order. Used as the single input to every hash.
//
// toJSON() is honored exactly as JSON.stringify does it (called once per value,
// with the property key), so that a value hashes identically before and after a
// JSON round-trip. Without this, a Date in an app payload would hash as `{}` on
// the client but as its ISO string on the Hub, and the bundle would be
// quarantined for hash mismatch.

export function canonicalize(value: unknown): unknown {
  return canonicalizeWithKey(value, "");
}

function canonicalizeWithKey(value: unknown, key: string): unknown {
  if (value !== null && typeof value === "object") {
    const toJson = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJson === "function") {
      const coerced = (toJson as (k: string) => unknown).call(value, key);
      // JSON.stringify does not re-apply toJSON to the coerced result.
      return canonicalizePlain(coerced);
    }
  }
  return canonicalizePlain(value);
}

function canonicalizePlain(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v, i) => canonicalizeWithKey(v, String(i)));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value as Record<string, unknown>).sort()) {
    out[k] = canonicalizeWithKey((value as Record<string, unknown>)[k], k);
  }
  return out;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}
