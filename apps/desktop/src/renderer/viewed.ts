// KAI-127 (the maintainer, 2026-12-03): viewing an agent marks its finished turn viewed. Green means "ready
// for review"; once the user has looked at the agent's output it is idle (gray). While the user looks
// at an agent, the app acknowledges that agent's open, unread turn-end and completion records
// (M20 attention.set acknowledge: acknowledged_at is the unread state, M20 section 2). Looking means
// its pane is the active one, or its Supervise tile is focused, or its phone screen is open, in a
// focused and visible window. Questions, approvals, blocks, errors, and requests are never
// acknowledged for the user: they need an answer, not a look.
//
// No polling (M16-C4): a send follows a user action (opening or focusing the agent, focusing the
// window) or a record event. Each record change is sent once, after the look has lasted
// VIEW_DWELL_MS, so skimming past agents marks nothing. A failed send is not retried on a timer;
// the next look or record change tries again.
import { useEffect, useRef, useSyncExternalStore } from "react";
import type { AttentionRecord } from "@kairos/ksp/ksp";
import { unreadReviewRecord } from "@kairos/domain/format-status";
import type { KairosBridge } from "./bridge.js";
import { uuidv7 } from "./uuid.js";

/** How long a look must last before the agent counts as viewed. */
export const VIEW_DWELL_MS = 800;

/** The records viewing an agent acknowledges: open, unread turn ends and completions. */
export function recordsToMarkViewed(records: readonly AttentionRecord[] | null | undefined): AttentionRecord[] {
  return (records ?? []).filter((r) => typeof r["attention_id"] === "string" && unreadReviewRecord(r));
}

/** One key per record change: a reopened record (newer updated_at) is sent again, a re-render is not. */
const sendKey = (r: AttentionRecord): string => `${String(r["attention_id"])}@${String(r["updated_at"] ?? "")}`;
const sent = new Set<string>();

/** Acknowledges each record once per change. Returns how many requests it sent. */
export function markViewed(call: (type: string, body: Record<string, unknown>) => Promise<unknown>, records: readonly AttentionRecord[] | null | undefined): number {
  let count = 0;
  for (const record of recordsToMarkViewed(records)) {
    const key = sendKey(record);
    if (sent.has(key)) continue;
    sent.add(key);
    count += 1;
    call("attention.set", { command_id: uuidv7(), op: "acknowledge", attention_id: record["attention_id"] }).catch(() => sent.delete(key));
  }
  return count;
}

/** Test hook: forget what was sent. */
export function resetMarkViewed(): void {
  sent.clear();
}

const windowShown = (): boolean => typeof document !== "undefined" && document.visibilityState === "visible";
const windowLooking = (): boolean => windowShown() && document.hasFocus();

function subscribeWindow(notify: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("focus", notify);
  window.addEventListener("blur", notify);
  document.addEventListener("visibilitychange", notify);
  return () => {
    window.removeEventListener("focus", notify);
    window.removeEventListener("blur", notify);
    document.removeEventListener("visibilitychange", notify);
  };
}

/**
 * True while this window is visible and focused: the user can be looking at it. `needsFocus` false
 * asks only that it be visible: the phone's web view is the whole screen while the app is in front.
 */
export function useWindowLooking(needsFocus = true): boolean {
  return useSyncExternalStore(subscribeWindow, needsFocus ? windowLooking : windowShown, () => false);
}

/**
 * Marks the agent's unread finished turn or completion viewed while `looking` holds in a focused,
 * visible window for VIEW_DWELL_MS. `bridge` null (or a surface that may not acknowledge) does nothing.
 * `needsFocus` false drops the focus condition (the phone; see useWindowLooking).
 */
export function useMarkViewed(bridge: KairosBridge | null, records: readonly AttentionRecord[] | null | undefined, looking: boolean, needsFocus = true): void {
  const windowActive = useWindowLooking(needsFocus);
  const latest = useRef(records);
  useEffect(() => { latest.current = records; }); // before the send below, which runs after its dwell
  // Every unread record, sent or not: the effect re-runs only when the look starts or a record
  // changes, never on the panes' once-a-second re-render, so a failed send waits for the next look.
  const pending = recordsToMarkViewed(records).map(sendKey).join(" ");
  useEffect(() => {
    if (bridge === null || !looking || !windowActive || pending === "") return;
    const timer = setTimeout(() => { markViewed((type, body) => bridge.ksp.call(type, body), latest.current); }, VIEW_DWELL_MS);
    return () => clearTimeout(timer);
  }, [bridge, looking, windowActive, pending]);
}
