// Byte caps for stored and forwarded user prompts (KAI-088 D1, the maintainer 2026-11-24). A character
// limit cannot bound UTF-8 size (61,440 CJK characters are 184,320 bytes), so prompts are cut by
// bytes, always on a code-point boundary: a surrogate pair or a multi-byte sequence is never split,
// and a lone surrogate becomes U+FFFD first, so the result always encodes and decodes cleanly.

/** Most UTF-8 bytes a prompt may carry, on the wire (JSON-escaped) and in `user_prompts.text`. */
export const PROMPT_MAX_BYTES = 61_440;

export type PromptCap = { text: string; bytes: number; truncated: boolean };

/**
 * Cuts `raw` to at most `maxBytes`. `measure: "utf8"` counts stored UTF-8 bytes; `measure: "json"`
 * counts the bytes the string adds inside a JSON body (escapes included, quotes excluded), which is
 * what the hook client needs to keep an agent.report body under M8's 64 KiB cap.
 */
export function capPrompt(raw: string, maxBytes: number = PROMPT_MAX_BYTES, measure: "utf8" | "json" = "utf8"): PromptCap {
  const text = raw.toWellFormed();
  const cost = (ch: string): number => (measure === "json" ? Buffer.byteLength(JSON.stringify(ch), "utf8") - 2 : Buffer.byteLength(ch, "utf8"));
  if (measure === "utf8" && Buffer.byteLength(text, "utf8") <= maxBytes) return { text, bytes: Buffer.byteLength(text, "utf8"), truncated: false };
  let used = 0;
  let end = 0;
  for (const ch of text) {
    const c = cost(ch);
    if (used + c > maxBytes) {
      const kept = text.slice(0, end);
      return { text: kept, bytes: Buffer.byteLength(kept, "utf8"), truncated: true };
    }
    used += c;
    end += ch.length;
  }
  return { text, bytes: Buffer.byteLength(text, "utf8"), truncated: false };
}
