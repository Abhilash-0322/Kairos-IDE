// M16 section 4.3: host-scoped attention (host_unresponsive, unmanaged) in one
// banner above the list, with the count, the newest summary, and Acknowledge.
// No Terminate: an unmanaged session has no durable record (M1 section 7).
// KAI-193 L5: a Mac asking to join (reason peer_join) gets Review, which opens Settings › Devices on
// its approval sheet through L4's SyncStore.requestApproval.
import { useRef, useState } from "react";
import type { AttentionRecord } from "@kairos/ksp/ksp";
import type { KairosBridge } from "../bridge.js";
import { runCommand } from "../commands.js";
import { isPeerJoinAttention } from "../devices-sync/store.js";

/** Review's message when no pending join matches the item any more (approved or denied elsewhere). */
export const JOIN_GONE = "This request has expired";

/** Review on a peer_join item: false from requestApproval means the join is gone, said in the banner. */
export async function reviewJoin(onReviewJoin: (attentionId: string) => Promise<boolean>, attentionId: string): Promise<string | null> {
  try {
    return (await onReviewJoin(attentionId)) ? null : JOIN_GONE;
  } catch (reason) {
    return (reason as Error).message;
  }
}

const OPEN_RECORD = (r: AttentionRecord): boolean => r["resolved_at"] == null;

export function HostBanner(props: { bridge: KairosBridge; records: AttentionRecord[]; onReviewJoin?: ((attentionId: string) => Promise<boolean>) | undefined }) {
  const [acked, setAcked] = useState<Set<string>>(new Set());
  const [pending, setPending] = useState(false);
  const locked = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const open = props.records.filter(OPEN_RECORD);
  if (open.length === 0) return null;
  const newest = open[open.length - 1]!;
  const kind = String(newest["kind"] ?? "attention");
  const summary = String(newest["summary"] ?? "");
  const id = String(newest["attention_id"]);
  const done = acked.has(id) || newest["acknowledged_at"] != null;
  const acknowledge = (record: AttentionRecord) => {
    if (locked.current) return;
    locked.current = true; setPending(true); setError(null);
    void runCommand({
      type: "attention.set",
      progressLabel: "Acknowledging…",
      call: (type, body) => props.bridge.ksp.call(type, body),
      body: (commandId) => ({ command_id: commandId, op: "acknowledge", attention_id: record["attention_id"] }),
      onPhase: (p) => {
        if (p.phase === "done") {
          locked.current = false; setPending(false);
          setAcked((s) => new Set(s).add(String(record["attention_id"])));
        } else if (p.phase === "failed") { locked.current = false; setPending(false); setError(p.message); }
        else if (p.phase === "review") setError("Needs a human");
      },
    }).catch((reason: unknown) => { locked.current = false; setPending(false); setError((reason as Error).message); });
  };
  return (
    <div className="banner fq-banner warn">
      <div>
        {open.length} host {open.length === 1 ? "record" : "records"} · {kind}: {summary}
        <button type="button" disabled={pending || done} onClick={() => acknowledge(newest)}>{done ? "Acknowledged" : pending ? "Acknowledging…" : "Acknowledge"}</button>
        {props.onReviewJoin !== undefined && isPeerJoinAttention(newest)
          ? <button type="button" className="fq-review-join" onClick={() => { setError(null); void reviewJoin(props.onReviewJoin!, id).then(setError); }}>Review</button>
          : null}
        {error !== null ? <span className="mark-error">{error}</span> : null}
      </div>
      {kind === "unmanaged" ? <div className="muted">Unmanaged session {String(newest["session_id"] ?? "")}: inspect or end it from the CLI.</div> : null}
    </div>
  );
}
