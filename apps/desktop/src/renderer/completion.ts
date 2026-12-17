// An agent's latest completion as M20 section 7 rule 4 text, from the shared
// formatter only (M20-C14: no status formatting outside
// packages/domain/src/format-status.ts). When the status view already carries
// the completion, the status line prints it, so no separate label is shown.
import type { AttentionRecord, CompletionView, StatusView } from "@kairos/ksp/ksp";
import { formatStatusParts, unreadReviewRecord } from "@kairos/domain/format-status";

export type CompletionLabel = { text: string; attentionStyling: boolean };

export function completionLabel(status: StatusView | null, completion: CompletionView | null | undefined, now: number): CompletionLabel | null {
  if (completion == null || status === null || status.completion != null) return null;
  const detail = {
    claimed_outcome: completion.claimed_outcome,
    validation_artifacts: completion.validation_artifacts.flatMap((a) => (typeof a.path === "string" ? [{ path: a.path }] : [])),
  };
  const parts = formatStatusParts({ ...status, completion: { completion_id: completion.completion_id, verified: completion.verified } }, now, detail);
  return parts.completion === null ? null : { text: parts.completion, attentionStyling: parts.attention_styling };
}

/**
 * KAI-127: a verified completion's color: green (ready for review) while its `completed` record is
 * open and unread, gray once viewed. An unverified claim gets none (M20 section 7 rule 4).
 */
export function completionTone(label: CompletionLabel, records: readonly AttentionRecord[] | null | undefined): "review" | "idle" | null {
  if (!label.attentionStyling) return null;
  return (records ?? []).some((r) => r["kind"] === "completed" && unreadReviewRecord(r)) ? "review" : "idle";
}
