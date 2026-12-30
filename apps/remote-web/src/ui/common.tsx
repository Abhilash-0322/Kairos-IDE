// Small shared pieces of the phone screens.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { AttentionRecord, StatusView } from "@kairos/ksp/browser";
import { formatAge, formatStatusParts, statusTone, type StatusTone } from "@kairos/domain/format-status";
import { SOURCE_CODE_URL } from "@kairos/domain/source-code";
import type { LinkState, RemoteControl } from "../control.js";

/** The source offer to everyone who uses Kairos over the network (AGPL-3.0 section 13, KAI-252). */
export function SourceCodeLink() {
  return <p className="fine dim">Kairos is free software (AGPL-3.0). <a className="source-code" href={SOURCE_CODE_URL} target="_blank" rel="noopener noreferrer">Source code</a></p>;
}

export function useNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

export function useLink(control: RemoteControl): LinkState {
  return useSyncExternalStore((notify) => control.onState(notify), () => control.state, () => control.state);
}

/**
 * The state dot's tone, the desktop's rule (KAI-127, statusTone in @kairos/domain): working (blue),
 * needs-you (orange: a permission prompt, a question, or a reported block), review (green: a finished
 * turn or completion not yet viewed), idle (gray: viewed, or ended), error (red: a failure, a
 * provider's API error, a lost runtime), and stale or unknown (dim). Without the agent's records a
 * finished turn reads idle.
 */
export function markerTone(status: StatusView | null | undefined, records?: readonly AttentionRecord[] | null): StatusTone {
  return statusTone(status, records);
}

/** One status line: state, source, markers, age (M16 rules, @kairos/domain), "status unknown" without one. */
export function StatusLine(props: { status: StatusView | null | undefined; now: number; records?: readonly AttentionRecord[] | null | undefined }) {
  if (props.status == null) return <span className="status-line dim">status unknown</span>;
  const parts = formatStatusParts(props.status, props.now, undefined, props.records);
  return (
    <span className={`status-line${props.status.stale ? " stale" : ""}`}>
      <span className={`dot tone-${markerTone(props.status, props.records)}`} aria-hidden="true" />
      <span className="state">{parts.state.replaceAll("_", " ")}</span>
      <span className="sep"> · </span>
      <span className="source">{parts.source}</span>
      {parts.markers.map((m) => <span key={m} className="marker"> · {m}</span>)}
      <span className="sep"> · </span>
      <span className="age">{parts.age}</span>
    </span>
  );
}

export function ageSince(iso: unknown, now: number): string {
  const at = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(at) ? formatAge(now - at) : "";
}
