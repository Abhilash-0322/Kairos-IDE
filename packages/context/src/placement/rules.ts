// The M6 section 3 fact contract as pure functions. The secret rules mirror
// benchmarks/scoped-data/RUBRIC.md section 5, which owns them; a benchmark test
// fails if the two lists differ.

import type { Scope, ValidateRejectCode } from "./types.js";

export const MAX_FACT_CHARACTERS = 200;
export const MAX_SENTENCES = 2;
export const TARGET_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;

// LF, VT, FF, CR, NEL, LS, PS, by code point (a regex here trips no-control-regex).
const LINE_BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x2028, 0x2029]);
const SENTENCE_BREAK = /(?<=[.!?])\s+/g;

export type SecretRule = { id: string; pattern: string; flags: string };

export const SECRET_RULES: readonly SecretRule[] = [
  { id: "aws-access-key", pattern: String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`, flags: "" },
  { id: "github-token", pattern: String.raw`\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b`, flags: "" },
  { id: "github-pat", pattern: String.raw`\bgithub_pat_[A-Za-z0-9_]{40,}\b`, flags: "" },
  { id: "anthropic-key", pattern: String.raw`\bsk-ant-[A-Za-z0-9_-]{20,}`, flags: "" },
  { id: "openai-key", pattern: String.raw`\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}`, flags: "" },
  { id: "slack-token", pattern: String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`, flags: "" },
  { id: "stripe-key", pattern: String.raw`\b(?:sk|rk)_live_[A-Za-z0-9]{16,}`, flags: "" },
  { id: "google-api-key", pattern: String.raw`\bAIza[0-9A-Za-z_-]{35}\b`, flags: "" },
  { id: "private-key", pattern: String.raw`-----BEGIN [A-Z ]*PRIVATE KEY-----`, flags: "" },
  { id: "jwt", pattern: String.raw`\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`, flags: "" },
  { id: "url-credentials", pattern: String.raw`[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]+@`, flags: "i" },
  {
    id: "assigned-secret",
    pattern: String.raw`\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)\b\s*[:=]\s*["']?[^\s"']{8,}`,
    flags: "i",
  },
];

const COMPILED = SECRET_RULES.map((rule) => ({ id: rule.id, regex: new RegExp(rule.pattern, rule.flags) }));

/** Unicode code points, as M10 section 3 counts them. */
export function characters(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** chars/4 rounded half up (M10 section 3). Always an estimate. */
export function estimateTokens(chars: number): number {
  return Math.floor((chars + 2) / 4);
}

export function sentenceCount(fact: string): number {
  return fact.split(SENTENCE_BREAK).length;
}

export function hasLineBreak(s: string): boolean {
  for (const ch of s) if (LINE_BREAKS.has(ch.codePointAt(0) ?? 0)) return true;
  return false;
}

/** IDs of the secret rules that match, in rule order. Empty means clean. */
export function scanSecrets(s: string): string[] {
  return COMPILED.filter((rule) => rule.regex.test(s)).map((rule) => rule.id);
}

export function isScope(s: string): s is Scope {
  return s === "user" || s === "project" || s === "task";
}

export function storedLine(fact: string): string {
  return `- ${fact}\n`;
}

/**
 * Rules 1 to 6 on the fact text. Returns the trimmed fact, or the first
 * rejection in rule order.
 */
export function checkFactText(raw: string): { ok: true; fact: string } | { ok: false; code: ValidateRejectCode; reason: string } {
  const fact = raw.trim();
  if (fact.length === 0) return { ok: false, code: "R_EMPTY", reason: "The fact is empty after trimming." };
  const n = characters(fact);
  if (n > MAX_FACT_CHARACTERS) return { ok: false, code: "R_TOO_LONG", reason: `The fact has ${n} characters; the limit is ${MAX_FACT_CHARACTERS}.` };
  if (hasLineBreak(fact)) return { ok: false, code: "R_MULTILINE", reason: "The fact contains a line break." };
  const sentences = sentenceCount(fact);
  if (sentences > MAX_SENTENCES) {
    return { ok: false, code: "R_TOO_MANY_SENTENCES", reason: `The fact has ${sentences} sentences; the limit is ${MAX_SENTENCES}.` };
  }
  const secrets = scanSecrets(fact);
  if (secrets.length > 0) return { ok: false, code: "R_SECRET", reason: `Secret scanner matched: ${secrets.join(", ")}.` };
  return { ok: true, fact };
}

/** True when `line` (with or without its LF) is already a line of `content`, ignoring one trailing CR per line. */
export function containsLine(content: string, line: string): boolean {
  const want = line.endsWith("\n") ? line.slice(0, -1) : line;
  for (const existing of content.split("\n")) {
    if ((existing.endsWith("\r") ? existing.slice(0, -1) : existing) === want) return true;
  }
  return false;
}

/** The bytes a file holds after appending `line`, adding a separating LF when the file lacks a final one. */
export function appendedContent(content: string, line: string): string {
  return content.length === 0 || content.endsWith("\n") ? content + line : `${content}\n${line}`;
}
