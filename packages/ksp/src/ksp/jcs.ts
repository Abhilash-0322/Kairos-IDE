// RFC 8785 JSON Canonicalization Scheme. ECMAScript's JSON.stringify already
// emits RFC 8785 numbers and strings; RFC 8785 adds object members sorted by
// their UTF-16 code units, which is the default JavaScript string order.
// M4 uses it for "re-encoded equal" (M4-C2) and for `input_hash` (section 7.3).
import { createHash } from "node:crypto";

export function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new TypeError("RFC 8785 has no encoding for a non-finite number");
    }
    const text = JSON.stringify(value);
    if (text === undefined) {
      throw new TypeError(`RFC 8785 has no encoding for ${typeof value}`);
    }
    return text;
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`).join(",")}}`;
}

/** M4 section 7.3 rule 3: lowercase hex SHA-256 of the body without `command_id`, by RFC 8785. */
export function inputHash(body: Record<string, unknown>): string {
  const { command_id: _omitted, ...rest } = body;
  return createHash("sha256").update(canonicalize(rest), "utf8").digest("hex");
}
