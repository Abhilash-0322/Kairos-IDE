// KAI-091 lane 10: the palette's fuzzy matcher. A query matches when its characters appear
// in order in the text (case-insensitive). The score rewards matches at word starts and runs
// of consecutive characters, and penalizes gaps, so "rv" ranks "Review mode" above
// "Prototype: reveal". Pure and allocation-light; the palette scores a few hundred items.

export type FuzzyMatch = { score: number; indices: number[] };

const isWordStart = (text: string, i: number): boolean => {
  if (i === 0) return true;
  const prev = text[i - 1]!;
  const here = text[i]!;
  return /[\s\-_./:·(]/.test(prev) || (prev === prev.toLowerCase() && here !== here.toLowerCase());
};

/**
 * One in-order match from `start`. With `preferWordStarts`, each character jumps ahead to the
 * next word start that holds it (unless a consecutive run continues); that can skip past the
 * only occurrence a later character needs, so the caller retries with earliest occurrences.
 */
function attempt(q: string, text: string, lower: string, start: number, preferWordStarts: boolean): FuzzyMatch | null {
  const indices: number[] = [];
  let score = 0;
  let at = start;
  for (let qi = 0; qi < q.length; qi += 1) {
    const ch = q[qi]!;
    if (ch === " ") continue; // A space separates words in the query; it need not match.
    let found = qi === 0 ? start : -1; // The first character is the candidate start itself.
    for (let i = at; qi > 0 && i < lower.length; i += 1) {
      if (lower[i] !== ch) continue;
      if (found === -1) found = i;
      if (!preferWordStarts || isWordStart(text, i)) { found = i; break; }
      if (indices.length > 0 && i === indices[indices.length - 1]! + 1) break; // A consecutive run beats a later word start.
    }
    if (found === -1) return null;
    const prev = indices.length > 0 ? indices[indices.length - 1]! : -1;
    score += 1;
    if (isWordStart(text, found)) score += 8;
    if (prev !== -1 && found === prev + 1) score += 5;
    if (prev !== -1) score -= Math.min(found - prev - 1, 6);
    indices.push(found);
    at = found + 1;
  }
  score -= Math.min(start, 10) / 2;
  if (lower.startsWith(q)) score += 10;
  return { score, indices };
}

/** The best in-order match of `query` in `text`, or null. An empty query matches everything with score 0. */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (q === "") return { score: 0, indices: [] };
  const lower = text.toLowerCase();
  let best: FuzzyMatch | null = null;
  for (let start = lower.indexOf(q[0]!); start !== -1; start = lower.indexOf(q[0]!, start + 1)) {
    // Review fix: the word-start preference alone gave false negatives ("abc" in "axbc b").
    const found = attempt(q, text, lower, start, true) ?? attempt(q, text, lower, start, false);
    // Earliest occurrences are a plain subsequence test: if it fails here, no later start can match.
    if (found === null) break;
    if (best === null || found.score > best.score) best = found;
  }
  return best;
}
