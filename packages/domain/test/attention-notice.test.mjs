// KAI-156 `kairos notify` in the pure domain: a notice (kind requested, reason notify) has its own
// notify class (This Mac on by default), its own words and color, its own record per notice, and
// the QChat orchestrator never treats it as a stopped agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { NOTICE_REASON, dedupeKey, isNoticeRecord, recordFromRow, rowFromRecord } from "@kairos/domain";
import { attentionCounts, attentionTone, attentionWord } from "@kairos/domain/format-status";
import { NOTIFY_CLASSES, NOTIFY_CLASS_LABELS, NOTIFY_DEFAULTS, RECORD_NOTIFY_CLASSES, channelsFor, isNotice, notifyClassOf, notifyKey } from "@kairos/domain/notifications";
import { watchReason } from "@kairos/domain/qchat";

const notice = { kind: "requested", reason: "notify" };

test("a notice is its own notify class, on for This Mac by default, off for email and iMessage", () => {
  assert.equal(NOTICE_REASON, "notify");
  assert.ok(isNoticeRecord(notice) && isNotice(notice));
  assert.ok(!isNotice({ kind: "requested", reason: "other" }));
  assert.ok(NOTIFY_CLASSES.includes("notice") && RECORD_NOTIFY_CLASSES.includes("notice"));
  assert.equal(NOTIFY_CLASS_LABELS.notice, "Notices sent with kairos notify");
  assert.equal(notifyClassOf(notice), "notice");
  assert.deepEqual([notifyKey("notice", "os"), NOTIFY_DEFAULTS["notify.notice.os"], NOTIFY_DEFAULTS["notify.notice.email"], NOTIFY_DEFAULTS["notify.notice.imessage"]], ["notify.notice.os", true, false, false]);
  assert.deepEqual(channelsFor(notice, NOTIFY_DEFAULTS), ["os"]);
  assert.deepEqual(channelsFor(notice, { ...NOTIFY_DEFAULTS, "notify.notice.os": false }), []);
  assert.deepEqual(channelsFor(notice, { ...NOTIFY_DEFAULTS, "notify.enabled": false }), []);
});

test("a notice reads as a notice in review color while unread; other requests keep their words", () => {
  const open = { ...notice, raised_at: "2026-12-07T07:30:00.000Z", updated_at: "2026-12-07T07:30:00.000Z", acknowledged_at: null, resolved_at: null };
  assert.equal(attentionWord("requested", "notify"), "notice");
  assert.equal(attentionWord("requested", "other"), "attention requested");
  assert.equal(attentionTone(open), "review");
  assert.ok(attentionCounts(open));
  assert.equal(attentionTone({ ...open, acknowledged_at: "2026-12-07T08:00:00.000Z" }), "idle");
  assert.equal(attentionTone({ kind: "requested", reason: "other" }), "needs-you");
  assert.equal(watchReason(notice), null);
});

test("task scope has its own dedupe key; a notice row round-trips its notice through the projection shape", () => {
  assert.equal(dedupeKey({ scope: "task", agent_id: null, task_id: "t1", kind: "requested", reason: "notify", session_id: null, host_session_id: null }), "task:t1:requested:notify");
  const record = {
    attention_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708194", scope: "task", agent_id: null, task_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708190", session_id: null, host_session_id: null, runtime_id: null,
    kind: "requested", reason: "notify", dedupe_key: "notice:x", summary: "T: b", raise_count: 1, updated_at: "2026-12-07T07:30:00.000Z", source: "coordinator", channel: "ksp:attention.notify",
    raised_at: "2026-12-07T07:30:00.000Z", observed_at: "2026-12-07T07:30:00.000Z", status_event_seq: 7, completion_id: null, acknowledged_at: null, resolved_at: null, resolution: null,
    notice: { title: "T", body: "b", file: null },
  };
  const row = rowFromRecord(record);
  assert.equal(row.notice_json, JSON.stringify(record.notice));
  assert.deepEqual(recordFromRow(row), record);
  const plain = { ...record, kind: "completed", reason: null };
  delete plain.notice;
  const plainRow = rowFromRecord(plain);
  assert.equal(plainRow.notice_json, null);
  assert.equal("notice" in recordFromRow(plainRow), false, "every other record keeps its shape");
});
