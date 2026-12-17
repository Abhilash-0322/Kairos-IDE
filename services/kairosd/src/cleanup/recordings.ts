// KAI-159 D2: retention for kairos-pty's session recordings. kairos-pty appends each
// session's whole terminal output to <support>/recordings/<session_id>/ in 1 MiB segment
// files (services/kairos-pty/rust/src/record.rs). While the task is open nothing is removed.
// Once it is resolved or cancelled, only the newest segments that together hold at most
// RECORDING_KEEP_BYTES stay. Trimming deletes whole old segments, never the newest one,
// which the host may still have open; generations.jsonl is small and stays.
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/** D2: a finished task keeps at most the last 2 MiB of each session's output. */
export const RECORDING_KEEP_BYTES = 2 * 1024 * 1024;

const SEGMENT = /^(\d{8,})\.seg$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

export interface TrimResult {
  session_id: string;
  before: number;
  after: number;
  removed: number;
  /** The newest segment alone is over the limit; it is left for the host, never rewritten. */
  over: boolean;
}

/** Segment files oldest first, with their sizes. */
function segments(dir: string): { name: string; size: number }[] {
  const out: { name: string; index: number; size: number }[] = [];
  for (const name of readdirSync(dir)) {
    const match = SEGMENT.exec(name);
    if (match === null) continue;
    try {
      out.push({ name, index: Number(match[1]), size: statSync(join(dir, name)).size });
    } catch {
      // Removed meanwhile.
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/** Trims one session's recording to its newest segments within `keep` bytes. Null when it has none. */
export function trimRecording(recordingsDir: string, sessionId: string, keep = RECORDING_KEEP_BYTES): TrimResult | null {
  if (!SAFE_ID.test(sessionId)) return null;
  const dir = join(recordingsDir, sessionId);
  if (!existsSync(dir)) return null;
  const segs = segments(dir);
  const before = segs.reduce((sum, s) => sum + s.size, 0);
  let kept = 0;
  let index = segs.length - 1;
  // The newest segment always stays; older ones stay while the total fits.
  if (index >= 0) kept += segs[index--]!.size;
  while (index >= 0 && kept + segs[index]!.size <= keep) kept += segs[index--]!.size;
  let removed = 0;
  for (let i = 0; i <= index; i += 1) {
    try {
      unlinkSync(join(dir, segs[i]!.name));
      removed += 1;
    } catch {
      kept += segs[i]!.size;
    }
  }
  return { session_id: sessionId, before, after: kept, removed, over: kept > keep };
}

/** Trims every listed session's recording; returns the ones that changed or are over the limit. */
export function trimRecordings(recordingsDir: string, sessionIds: readonly string[], keep = RECORDING_KEEP_BYTES): TrimResult[] {
  if (!existsSync(recordingsDir)) return [];
  const out: TrimResult[] = [];
  for (const id of sessionIds) {
    const result = trimRecording(recordingsDir, id, keep);
    if (result !== null && (result.removed > 0 || result.over)) out.push(result);
  }
  return out;
}
