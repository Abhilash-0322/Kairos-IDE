// M8 section 9: a completion report becomes verified only when every Phase 1 rule holds. The
// containment rule is KAI-034's resolveArtifact (../artifacts.ts, M8-C16), reused, never copied.
// Kairos never runs an ArtifactRef's `command`; it is provenance only (section 9 security rule 1).
import { resolveArtifact, type ArtifactRef, type ArtifactRoots, type RefusedArtifact, type ResolvedArtifact } from "../artifacts.js";

/** Section 11: at most this many `validation_artifacts` per completion. */
export const MAX_VALIDATION_ARTIFACTS = 64;

export interface CompletionReport {
  claimed_outcome: unknown;
  validation_artifacts: unknown;
  remaining_risks: unknown;
}

export type CheckedArtifact = { ref: unknown } & (ResolvedArtifact | RefusedArtifact);

export interface CompletionEvaluation {
  verified: boolean;
  /** The rules that failed, named so surfaces can say why a claim is "claimed, not verified". */
  failing_rules: string[];
  artifacts: CheckedArtifact[];
}

const isRef = (value: unknown): value is ArtifactRef =>
  typeof value === "object" &&
  value !== null &&
  (("path" in value && typeof value.path === "string") || ("command" in value && "output_path" in value && typeof value.command === "string" && typeof value.output_path === "string"));

/**
 * Checks a report against section 9. Never evidence [MP]: an exit code, terminal text, a turn end,
 * a provider stop or final message, or silence; none of those is an input here, by construction.
 */
export function evaluateCompletion(report: CompletionReport, roots: ArtifactRoots): CompletionEvaluation {
  const failing: string[] = [];
  if (typeof report.claimed_outcome !== "string" || report.claimed_outcome.trim() === "") failing.push("claimed_outcome is empty");
  if (!Array.isArray(report.remaining_risks) || !report.remaining_risks.every((r) => typeof r === "string")) failing.push("remaining_risks is not a list of strings");
  const named = Array.isArray(report.validation_artifacts) ? report.validation_artifacts : null;
  const artifacts: CheckedArtifact[] = [];
  if (named === null || named.length === 0) {
    failing.push("no validation artifact");
  } else if (named.length > MAX_VALIDATION_ARTIFACTS) {
    failing.push(`more than ${MAX_VALIDATION_ARTIFACTS} validation artifacts`);
  } else {
    for (const ref of named) {
      const result: ResolvedArtifact | RefusedArtifact = isRef(ref) ? resolveArtifact(ref, roots) : { ok: false, evidence: "absent", reason: "not an ArtifactRef" };
      artifacts.push({ ref, ...result });
      if (!result.ok) failing.push(`artifact refused (${result.evidence}): ${result.reason}`);
    }
  }
  return { verified: failing.length === 0, failing_rules: failing, artifacts };
}
