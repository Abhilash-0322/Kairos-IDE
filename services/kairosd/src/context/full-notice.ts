// KAI-240: the notice on a scope file (data.md) that has no room left. The byte budgets are by design
// (M6 section 5); this only makes a refusal visible. kairosd writes the sentence, so the app and
// `kairos context read` say the same thing. It carries counts and times, never a refused entry's text.
import { MAX_FACT_CHARACTERS, type Scope } from "@kairos/context";

/** The stored size of the longest entry in single-byte characters: "- ", the fact, and its newline. */
export const LONG_ENTRY_BYTES = MAX_FACT_CHARACTERS + 3;

/** `context.read`'s optional `full`. */
export type FullNotice = { refused: number; since: string | null; last_at: string | null; text: string };

const SCOPE_NAME: Readonly<Record<Scope, string>> = { user: "Your user data file", project: "This project's data file", task: "This task's data file" };
const count = (n: number): string => String(n).replace(/\B(?=(\d{3})+$)/g, ",");

/** The local calendar day, as YYYY-MM-DD. */
function day(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * A file is full when a long entry no longer fits, or when an entry was refused and the file has not
 * changed since (an entry in multi-byte characters can need more room than LONG_ENTRY_BYTES).
 */
export function fullNotice(input: {
  scope: Scope; bytes: number; limit: number; mtimeMs: number; refused: number; since: number | null; last_at: number | null;
}): FullNotice | null {
  const { bytes, limit, refused, since, last_at } = input;
  const refusing = refused > 0 && last_at !== null && last_at >= input.mtimeMs;
  if (limit - bytes >= LONG_ENTRY_BYTES && !refusing) return null;
  const head = `${SCOPE_NAME[input.scope]} is full: ${count(bytes)} of ${count(limit)} bytes used.`;
  const tail = refused > 0 && since !== null
    ? `Kairos refused ${count(refused)} new ${refused === 1 ? "entry" : "entries"} since ${day(since)}. Entries that do not fit are not saved until you remove or shorten lines in data.md.`
    : "No entry was refused yet, but a long one no longer fits. Remove or shorten lines in data.md to make room.";
  return {
    refused,
    since: since === null ? null : new Date(since).toISOString(),
    last_at: last_at === null ? null : new Date(last_at).toISOString(),
    text: `${head} ${tail}`,
  };
}
