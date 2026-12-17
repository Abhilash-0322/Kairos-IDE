// M10 section 3: the one token estimate rule, shared by M6 selection, the scoped-data harness,
// and usage_events. Counts Unicode code points (not UTF-16 units, not grapheme clusters), then
// chars/4 rounded half up in integer arithmetic.

export const ESTIMATE_METHOD = "chars/4" as const;
export type EstimateMethod = typeof ESTIMATE_METHOD;

/** Unicode code points in `s`. */
export function characters(s: string): number {
  let n = 0;
  for (const _ of s) n++;
  return n;
}

/** chars/4, rounded half up. `chars` must be a non-negative integer. */
export function estimateTokens(chars: number): number {
  if (!Number.isSafeInteger(chars) || chars < 0) throw new RangeError(`characters must be a non-negative integer, not ${chars}`);
  return Math.floor((chars + 2) / 4);
}
