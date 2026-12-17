// Tailscale prints node and user IDs as int64 JSON numbers. Real IDs on this tailnet are near
// 2^52 and Tailscale may issue larger ones, which JSON.parse would round silently, so a lookup
// like User[Self.UserID] would miss. Integers outside the safe range are quoted before parsing.

/** Wraps every integer literal that is not a safe JS integer in quotes; strings pass untouched. */
export function quoteBigIntegers(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let j = i + 1;
      while (j < text.length && /[0-9.eE+-]/.test(text[j]!)) j += 1;
      const token = text.slice(i, j);
      out += /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token)) ? `"${token}"` : token;
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Parses CLI JSON with big integers kept as strings; null for output that is not JSON. */
export function parseCliJson(text: string): Json | null {
  try {
    return JSON.parse(quoteBigIntegers(text)) as Json;
  } catch {
    return null;
  }
}

export const isObject = (value: unknown): value is Record<string, Json> => typeof value === "object" && value !== null && !Array.isArray(value);
export const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
/** An ID that may arrive as a number (safe) or a quoted string (big); always compared as text. */
export const idText = (value: unknown): string | null => (typeof value === "number" ? String(value) : str(value));
export const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
