// KAI-193 L3, criterion M21-C6: unit fixtures for every file merge case (merge.ts), the reconcile
// decision table, and the path rules (paths.ts). Pure: no storage, no disk.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decide, mergeVersions } from "../dist/sync/files/merge.js";
import { classify, conflictCopyPath, fileId, isConflictCopy, labelPart } from "../dist/sync/files/paths.js";

const b = (text) => Buffer.from(text, "utf8");
const T1 = "1797030000000-000001-host-a";
const T2 = "1797030000500-000001-host-b";

test("M21-C6 append: both sides appended to the base; the result is base, then each side's lines in HLC order", () => {
  const base = b("# Log\n- one\n");
  const local = { bytes: b("# Log\n- one\n- from A\n"), hlc: T2 };
  const remote = { bytes: b("# Log\n- one\n- from B\n"), hlc: T1 };
  const out = mergeVersions(local, remote, [base], { text: true });
  assert.equal(out.kind, "append");
  assert.equal(out.bytes.toString(), "# Log\n- one\n- from B\n- from A\n", "B's HLC is earlier, so its lines come first");
  const flipped = mergeVersions({ ...local, hlc: T1 }, { ...remote, hlc: T2 }, [base], { text: true });
  assert.equal(flipped.bytes.toString(), "# Log\n- one\n- from A\n- from B\n");
});

test("M21-C6 append: a part without a final newline gets one, so lines never run together", () => {
  const out = mergeVersions({ bytes: b("base\nA"), hlc: T1 }, { bytes: b("base\nB\n"), hlc: T2 }, [b("base\n")], { text: true });
  assert.equal(out.kind, "append");
  assert.equal(out.bytes.toString(), "base\nA\nB\n");
});

test("M21-C6 append: the first base candidate both sides start with is used", () => {
  const out = mergeVersions({ bytes: b("x\ny\nA\n"), hlc: T1 }, { bytes: b("x\ny\nB\n"), hlc: T2 }, [null, b("nope\n"), b("x\ny\n")], { text: true });
  assert.equal(out.kind, "append");
  assert.equal(out.bytes.toString(), "x\ny\nA\nB\n");
});

test("M21-C6 append: one side unchanged from the base, or both appended the same text, keeps the text once", () => {
  const base = b("a\n");
  assert.equal(mergeVersions({ bytes: base, hlc: T1 }, { bytes: b("a\nb\n"), hlc: T2 }, [base], { text: true }).bytes.toString(), "a\nb\n");
  assert.equal(mergeVersions({ bytes: b("a\nb\n"), hlc: T1 }, { bytes: b("a\nb\n"), hlc: T2 }, [base], { text: true }).bytes.toString(), "a\nb\n");
});

test("M21-C6 conflict: an edit that is not an append keeps the later HLC at the path", () => {
  const base = b("title: one\n");
  const local = { bytes: b("title: two\n"), hlc: T1 };
  const remote = { bytes: b("title: three\n"), hlc: T2 };
  assert.deepEqual(mergeVersions(local, remote, [base], { text: true }), { kind: "conflict", keep: "remote" });
  assert.deepEqual(mergeVersions({ ...local, hlc: T2 }, { ...remote, hlc: T1 }, [base], { text: true }), { kind: "conflict", keep: "local" });
});

test("M21-C6 conflict: no known base, a binary file, or a non-text path never splices", () => {
  assert.equal(mergeVersions({ bytes: b("a\nA\n"), hlc: T1 }, { bytes: b("a\nB\n"), hlc: T2 }, [null], { text: true }).kind, "conflict", "no base");
  assert.equal(mergeVersions({ bytes: b("a\nA\n"), hlc: T1 }, { bytes: b("a\nB\n"), hlc: T2 }, [], { text: true }).kind, "conflict", "no candidates");
  const bin = Buffer.from([0x89, 0x50, 0x00, 0x01]);
  assert.equal(mergeVersions({ bytes: Buffer.concat([bin, b("A")]), hlc: T1 }, { bytes: Buffer.concat([bin, b("B")]), hlc: T2 }, [bin], { text: true }).kind, "conflict", "binary");
  assert.equal(mergeVersions({ bytes: b("a\nA\n"), hlc: T1 }, { bytes: b("a\nB\n"), hlc: T2 }, [b("a\n")], { text: false }).kind, "conflict", "non-text path");
});

const state = (over) => ({ disk: "S0", synced: "S0", syncedHere: false, known: true, manifest: "S0", manifestBase: null, manifestDeleted: false, ...over });

test("reconcile: one side changed wins (local edit records; a remote edit is taken)", () => {
  assert.deepEqual(decide(state({ disk: "S1" })), { action: "record_local" }, "only this host edited");
  assert.deepEqual(decide(state({ manifest: "S1", manifestBase: "S0" })), { action: "take_remote" }, "only the other host edited");
  assert.deepEqual(decide(state({ manifest: "S1", manifestBase: "S9", syncedHere: false })), { action: "take_remote" }, "a relayed version: its author merges");
  assert.deepEqual(decide(state({ disk: "S1", manifest: "S1" })), { action: "in_step" });
  assert.deepEqual(decide(state({ known: false, disk: "S1", synced: null, manifest: null })), { action: "record_local" }, "a new local file");
  assert.deepEqual(decide(state({ disk: null, synced: null, manifest: "S1", manifestBase: null })), { action: "take_remote" }, "a new remote file");
});

test("reconcile: both changed merges exactly once (on the host whose own version lost)", () => {
  assert.deepEqual(decide(state({ syncedHere: true, manifest: "S2", manifestBase: "S0", synced: "S1", disk: "S1" })), { action: "merge", localUnrecorded: false });
  assert.deepEqual(decide(state({ disk: "S3", synced: "S0", manifest: "S2", manifestBase: "S0" })), { action: "merge", localUnrecorded: true }, "an unrecorded local edit");
  // The winner's host: its manifest row is its own version, so there is nothing to merge.
  assert.deepEqual(decide(state({ syncedHere: true, disk: "S2", synced: "S2", manifest: "S2", manifestBase: "S0" })), { action: "in_step" });
});

test("reconcile: deletes never beat an edit", () => {
  assert.deepEqual(decide(state({ manifest: null, manifestDeleted: true, manifestBase: "S0" })), { action: "delete_local" }, "remote delete, no local edit");
  assert.deepEqual(decide(state({ syncedHere: true, synced: "S1", disk: "S1", manifest: null, manifestDeleted: true, manifestBase: "S0" })), { action: "record_local" }, "a delete made on an older version loses to this host's edit");
  assert.deepEqual(decide(state({ disk: "S1", manifest: null, manifestDeleted: true, manifestBase: "S0" })), { action: "record_local" }, "remote delete, local unrecorded edit");
  assert.deepEqual(decide(state({ disk: null, manifest: "S2", manifestBase: "S0" })), { action: "take_remote" }, "local delete, remote edit");
  assert.deepEqual(decide(state({ disk: null })), { action: "record_local" }, "local delete only");
});

test("paths: the three roots sync; worktrees, Git, scratch, transcripts and temp files do not", () => {
  assert.deepEqual(classify("tasks/KAI-193/plan.md"), { scope: "task", folder: "KAI-193", path: "plan.md" });
  assert.deepEqual(classify("projects/01a2388d-95a7-773e-b8b4-18ca1e29aa47/evidence/a.png"), { scope: "project", folder: "01a2388d-95a7-773e-b8b4-18ca1e29aa47", path: "evidence/a.png" });
  assert.deepEqual(classify("user/data.md"), { scope: "user", folder: null, path: "data.md" });
  for (const skipped of ["tasks/KAI-1/.worktrees/x/a.md", "tasks/KAI-1/repo/.git/HEAD", "tasks/KAI-1/scratch/a.md", "tasks/KAI-1/transcripts/t.jsonl", "tasks/KAI-1/.DS_Store",
    "tasks/KAI-1/.plan.md.1234.tmp", "tasks/KAI-1/.plan.md.ab12.kairos-sync-tmp", "projects/not-a-uuid/plan.md", "logs/kairosd.log", "tasks/KAI-1", "artifacts/sha256/00/x"]) {
    assert.equal(classify(skipped), null, skipped);
  }
});

test("paths: conflict copy names and stable file IDs", () => {
  const ms = new Date(2026, 11, 11, 15, 0).getTime();
  assert.equal(conflictCopyPath("evidence/report.md", "Mac Mini", ms), "evidence/report.conflict-Mac-Mini-2026-12-11.md");
  assert.equal(conflictCopyPath("Makefile", "MacBook Pro", ms, 2), "Makefile.conflict-MacBook-Pro-2026-12-11-2");
  assert.ok(isConflictCopy("evidence/report.conflict-Mac-Mini-2026-12-11.md"));
  assert.equal(labelPart("  "), "host");
  assert.equal(fileId("task", "t1", "plan.md"), fileId("task", "t1", "plan.md"));
  assert.notEqual(fileId("task", "t1", "plan.md"), fileId("task", "t2", "plan.md"));
  assert.match(fileId("user", null, "data.md"), /^[0-9a-f]{32}$/);
});

test("R3 M3: the longest qualifying base wins, so text both sides already share is never appended twice", () => {
  // After a merge whose record failed: the disk holds S+R+L, the manifest S+R, and S is a base too.
  const S = b("- start\n");
  const remote = { bytes: b("- start\n- R\n"), hlc: T1 };
  const local = { bytes: b("- start\n- R\n- L\n"), hlc: T2 };
  const out = mergeVersions(local, remote, [S, remote.bytes], { text: true });
  assert.equal(out.kind, "append");
  assert.equal(out.bytes.toString(), "- start\n- R\n- L\n");
  assert.equal(mergeVersions(local, remote, [remote.bytes, S], { text: true }).bytes.toString(), "- start\n- R\n- L\n", "order of candidates does not matter");
});

test("R3 m2: case-only and Unicode-normalization variants of a path are one manifest row, as they are one file on APFS", () => {
  assert.equal(fileId("task", "t1", "Plan.md"), fileId("task", "t1", "plan.md"));
  assert.equal(fileId("project", "p", "notes/café.md"), fileId("project", "p", "notes/café.md"), "NFC and NFD");
  assert.notEqual(fileId("task", "t1", "plan.md"), fileId("task", "t1", "plan2.md"));
});
