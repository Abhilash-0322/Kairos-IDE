// M10 section 4: provider accounting, ported from Focus Queue's PromptUsageEvent
// (Sources/FocusQueueCore/PromptUsageMetrics.swift). Claude reports cache reads and writes
// outside input_tokens; Codex and Kimi already count cached tokens as input.

export interface ReportedCounts {
  provider: string | null;
  actual_input_tokens: number | null;
  actual_output_tokens: number | null;
  actual_total_tokens: number | null;
  cached_input_tokens: number | null;
}

/** The whole prompt the provider processed, or null when it reported no input. */
export function reportedInput(e: ReportedCounts): number | null {
  if (e.actual_input_tokens === null) return null;
  return e.provider === "claude" ? e.actual_input_tokens + (e.cached_input_tokens ?? 0) : e.actual_input_tokens;
}

/**
 * Input plus output, rebuilt from parts whenever they exist, because older Claude records stored
 * a total without cached input. With no parts, the stored total (possibly null).
 */
export function reportedTotal(e: ReportedCounts): number | null {
  const input = reportedInput(e);
  if (input === null && e.actual_output_tokens === null) return e.actual_total_tokens;
  return (input ?? 0) + (e.actual_output_tokens ?? 0);
}

/** True when the provider reported any count for this event. */
export const isReported = (e: ReportedCounts): boolean =>
  e.actual_input_tokens !== null || e.actual_output_tokens !== null || e.actual_total_tokens !== null || e.cached_input_tokens !== null;
