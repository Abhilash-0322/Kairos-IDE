// KAI-091 Lane 5 (M17 save and conflict flow, P7): the editor session
// against a fake disk that behaves like Lane 2's files API (paged file.read,
// whole-file disk_revision, file.save with expected_disk_revision, conflicts
// with details.disk_revision, read-only roots). Every save attempt carries a
// fresh command_id.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { readWholeFile } from "../dist/renderer/api/files.js";
import { DraftStore, MemoryStorage } from "../dist/renderer/files/drafts.js";
import { copyPathFor, EditorSession, toBufferText } from "../dist/renderer/files/editor-session.js";
import { FakeBridge } from "./fake-bridge.mjs";

const rev = (text) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
const kspError = (code, message, details) => Object.assign(new Error(message), { code, details });

/** A fake files API over an in-memory disk. pageBytes forces paging (ASCII text only). */
function fakeDisk({ files = {}, pageBytes = 1 << 20, readOnly = false } = {}) {
  const bridge = new FakeBridge();
  const disk = new Map(Object.entries(files));
  const hooks = { beforeSave: null, beforeRead: null, afterRead: null };
  bridge.on("file.read", async (body) => {
    await hooks.beforeRead?.(body);
    const text = disk.get(body.path);
    if (text === undefined) return kspError("E_NOT_FOUND", `"${body.path}" does not exist`, { path: body.path });
    const bytes = Buffer.byteLength(text);
    const offset = body.offset ?? 0;
    const length = Math.min(body.length ?? pageBytes, pageBytes, bytes - offset);
    const slice = text.slice(offset, offset + length);
    const binary = text.includes("\0");
    const response = {
      path: body.path, tier: binary ? "binary" : bytes > 16 * 2 ** 20 ? "viewer" : bytes > 2 * 2 ** 20 ? "plain" : "full", encoding: "utf-8",
      eol: text.includes("\r\n") ? (text.replace(/\r\n/g, "").includes("\n") ? "mixed" : "crlf") : text.includes("\n") ? "lf" : "none",
      text: binary ? null : slice, bytes, disk_revision: rev(text), truncated: !(offset === 0 && length >= bytes), long_lines: false, offset, length, mtime_ms: 0,
    };
    // afterRead holds a response already read from disk (a slow read that the disk outruns).
    await hooks.afterRead?.(body);
    return response;
  });
  bridge.on("file.stat", async (body) => ({
    entries: body.paths.map((path) => (disk.has(path) ? { path, exists: true, kind: "file", disk_revision: rev(disk.get(path)), size: disk.get(path).length, mtime_ms: 0 } : { path, exists: false, kind: null, disk_revision: null, size: null, mtime_ms: null })),
  }));
  bridge.on("file.save", async (body) => {
    hooks.beforeSave?.(body);
    if (readOnly) return kspError("E_READ_ONLY", "the repository root is read-only", { root_kind: "repository" });
    const current = disk.has(body.path) ? rev(disk.get(body.path)) : null;
    if (current !== body.expected_disk_revision) return kspError("E_REVISION_CONFLICT", `"${body.path}" changed on disk since it was read`, { disk_revision: current, path: body.path });
    disk.set(body.path, body.text);
    return { path: body.path, disk_revision: rev(body.text), bytes: Buffer.byteLength(body.text) };
  });
  return { bridge, disk, hooks };
}

/** A BufferHost that behaves like the editor view. */
function host(initial = "") {
  let text = initial;
  return { get: () => text, set: (t) => { text = t; }, type: (t) => { text = t; } };
}

const ROOT = { kind: "workspace", agent_id: "a1" };
let ids = 0;
const newId = () => `0190a000-0000-7000-8000-${String(++ids).padStart(12, "0")}`;

async function opened(files, path = "a.txt", extra = {}) {
  const fake = fakeDisk({ files, ...extra.disk });
  const drafts = extra.drafts ?? new DraftStore(new MemoryStorage());
  const opens = [];
  const session = new EditorSession(fake.bridge, extra.root ?? ROOT, path, { drafts, newId, openPath: (p) => opens.push(p), setTimer: () => 0, clearTimer: () => {} });
  const view = host();
  session.attach(view);
  await session.open();
  return { ...fake, session, view, drafts, opens };
}

const BASE = "one\ntwo\nthree\nfour\nfive\nsix\n";

test("readWholeFile loops pages until offset + length reaches bytes", async () => {
  const text = "x".repeat(25) + "\n" + "y".repeat(30);
  const { bridge } = fakeDisk({ files: { "a.txt": text }, pageBytes: 10 });
  const read = await readWholeFile(bridge, ROOT, "a.txt");
  assert.equal(read.text, text);
  assert.equal(read.truncated, false);
  assert.equal(bridge.callsOf("file.read").length, 6);
});

test("readWholeFile restarts when the disk revision changes mid-read", async () => {
  const { bridge, disk, hooks } = fakeDisk({ files: { "a.txt": "a".repeat(30) }, pageBytes: 10 });
  let reads = 0;
  hooks.beforeRead = () => { if (++reads === 2) disk.set("a.txt", "b".repeat(30)); };
  const read = await readWholeFile(bridge, ROOT, "a.txt");
  assert.equal(read.text, "b".repeat(30));
});

test("open: a full-tier UTF-8 file is editable with highlighting; text is LF in the buffer", async () => {
  const { session, view } = await opened({ "a.txt": "a\r\nb\r\n" });
  const s = session.snapshot();
  assert.equal(s.phase, "ready");
  assert.equal(s.mode, "edit");
  assert.equal(s.highlight, true);
  assert.equal(s.canCompare, true);
  assert.equal(view.get(), "a\nb\n");
  assert.equal(toBufferText("a\r\nb\rc"), "a\nb\nc");
});

test("open: repository roots, mixed endings, binary, and missing files", async () => {
  const repo = await opened({ "a.txt": BASE }, "a.txt", { root: { kind: "repository", project_id: "p1" } });
  assert.equal(repo.session.snapshot().mode, "readonly");
  assert.match(repo.session.snapshot().readOnlyReason, /Repository files are read-only/);
  assert.equal(await repo.session.save(), "readonly");
  assert.equal(repo.bridge.callsOf("file.save").length, 0);
  const mixed = await opened({ "a.txt": "a\r\nb\nc" });
  assert.equal(mixed.session.snapshot().mode, "readonly");
  const binary = await opened({ "a.bin": "ab\0cd" }, "a.bin");
  assert.equal(binary.session.snapshot().mode, "binary");
  const missing = await opened({}, "gone.txt");
  assert.equal(missing.session.snapshot().phase, "error");
  assert.match(missing.session.snapshot().error, /gone.txt does not exist/);
});

test("open: a file larger than one save frame opens read-only with the reason", async () => {
  const { session } = await opened({ "big.txt": "z".repeat(200_000) }, "big.txt");
  assert.equal(session.snapshot().mode, "readonly");
  assert.match(session.snapshot().readOnlyReason, /one save frame/);
});

test("save: expected_disk_revision is the last read revision; one command_id per attempt", async () => {
  const { session, view, disk, bridge } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("two", "TWO"));
  session.edited();
  assert.equal(session.snapshot().dirty, true);
  assert.equal(await session.save(), "saved");
  assert.equal(disk.get("a.txt"), BASE.replace("two", "TWO"));
  assert.equal(session.snapshot().dirty, false);
  view.type(BASE.replace("two", "2"));
  assert.equal(await session.save(), "saved");
  const saves = bridge.callsOf("file.save");
  assert.equal(saves[0].body.expected_disk_revision, rev(BASE));
  assert.equal(saves[1].body.expected_disk_revision, rev(BASE.replace("two", "TWO")));
  assert.notEqual(saves[0].body.command_id, saves[1].body.command_id);
});

test("save conflict with non-overlapping edits merges, saves, and says so", async () => {
  const { session, view, disk, bridge } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("one", "ONE"));
  session.edited();
  disk.set("a.txt", BASE.replace("six", "SIX")); // an agent writes meanwhile
  assert.equal(await session.save(), "merged");
  const merged = BASE.replace("one", "ONE").replace("six", "SIX");
  assert.equal(disk.get("a.txt"), merged);
  assert.equal(view.get(), merged, "the buffer shows the merged text");
  assert.equal(session.snapshot().dirty, false);
  assert.deepEqual(session.snapshot().notice, { text: "Merged disk changes and saved", tone: "success" });
  const saves = bridge.callsOf("file.save");
  assert.equal(saves.length, 2);
  assert.notEqual(saves[0].body.command_id, saves[1].body.command_id, "the merged save is a new attempt with a new command_id");
  assert.equal(saves[1].body.expected_disk_revision, rev(BASE.replace("six", "SIX")));
});

test("save conflict with overlapping edits blocks the save and never writes", async () => {
  const { session, view, disk, bridge } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("three", "mine"));
  session.edited();
  const theirs = BASE.replace("three", "theirs");
  disk.set("a.txt", theirs);
  assert.equal(await session.save(), "conflict");
  assert.equal(disk.get("a.txt"), theirs, "the agent's write survives");
  const banner = session.snapshot().banner;
  assert.equal(banner.kind, "conflict");
  assert.equal(banner.reason, "save");
  assert.equal(banner.blocking, true);
  assert.equal(banner.theirs, theirs);
  assert.equal(await session.save(), "blocked", "Cmd+S stays blocked until a choice");
  assert.equal(bridge.callsOf("file.save").length, 1);
});

test("conflict choices: Keep mine overwrites only the disk version shown", async () => {
  const { session, view, disk } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("three", "mine"));
  disk.set("a.txt", BASE.replace("three", "theirs"));
  await session.save();
  assert.equal(await session.keepMine(), "saved");
  assert.equal(disk.get("a.txt"), BASE.replace("three", "mine"));
  assert.equal(session.snapshot().banner, null);
});

test("conflict choices: Keep mine against a newer unseen write shows it instead of overwriting", async () => {
  const { session, view, disk } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("three", "mine"));
  disk.set("a.txt", BASE.replace("three", "theirs"));
  await session.save();
  disk.set("a.txt", BASE.replace("three", "newer"));
  assert.equal(await session.keepMine(), "conflict");
  assert.equal(disk.get("a.txt"), BASE.replace("three", "newer"));
  assert.equal(session.snapshot().banner.theirs, BASE.replace("three", "newer"));
});

test("conflict choices: Take disk follows the disk and clears the draft", async () => {
  const { session, view, disk, drafts } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("three", "mine"));
  session.flushDraft();
  assert.ok(drafts.find(ROOT, "a.txt"));
  disk.set("a.txt", BASE.replace("three", "theirs"));
  await session.save();
  session.takeDisk();
  assert.equal(view.get(), BASE.replace("three", "theirs"));
  assert.equal(session.snapshot().dirty, false);
  assert.equal(drafts.find(ROOT, "a.txt"), null);
});

test("conflict choices: Save copy writes mine beside the file and opens it", async () => {
  const { session, view, disk, opens } = await opened({ "src/a.ts": BASE, "src/a.mine.ts": "taken" }, "src/a.ts");
  view.type(BASE.replace("three", "mine"));
  disk.set("src/a.ts", BASE.replace("three", "theirs"));
  await session.save();
  assert.equal(await session.saveCopy(), "saved");
  assert.equal(disk.get("src/a.mine-2.ts"), BASE.replace("three", "mine"), "an existing copy name is skipped");
  assert.equal(disk.get("src/a.mine.ts"), "taken");
  assert.deepEqual(opens, ["src/a.mine-2.ts"]);
  assert.equal(view.get(), BASE.replace("three", "theirs"));
  assert.equal(copyPathFor("Makefile", 1), "Makefile.mine");
  assert.equal(copyPathFor(".env", 3), ".env.mine-3");
});

test("compare toggles only during a conflict on the full tier", async () => {
  const { session, view, disk } = await opened({ "a.txt": BASE });
  session.toggleCompare();
  assert.equal(session.snapshot().comparing, false);
  view.type(BASE.replace("three", "mine"));
  disk.set("a.txt", BASE.replace("three", "theirs"));
  await session.save();
  session.toggleCompare();
  assert.equal(session.snapshot().comparing, true);
});

test("poll: a clean buffer reloads silently from disk", async () => {
  const { session, view, disk } = await opened({ "a.txt": BASE });
  disk.set("a.txt", `${BASE}seven\n`);
  await session.poll();
  assert.equal(view.get(), `${BASE}seven\n`);
  assert.equal(session.snapshot().banner, null);
  assert.equal(session.baseRevision, rev(`${BASE}seven\n`));
});

test("poll: a dirty buffer shows Changed on disk; Save still merges non-overlapping edits", async () => {
  const { session, view, disk, bridge } = await opened({ "a.txt": BASE });
  view.type(BASE.replace("one", "ONE"));
  session.edited();
  disk.set("a.txt", BASE.replace("six", "SIX"));
  await session.poll();
  const banner = session.snapshot().banner;
  assert.equal(banner.kind, "conflict");
  assert.equal(banner.reason, "disk");
  assert.equal(banner.blocking, false);
  assert.equal(view.get(), BASE.replace("one", "ONE"), "the buffer is untouched");
  const reads = bridge.callsOf("file.read").length;
  await session.poll();
  assert.equal(bridge.callsOf("file.read").length, reads, "a revision already shown is not re-read every tick");
  assert.equal(await session.save(), "merged");
  assert.equal(disk.get("a.txt"), BASE.replace("one", "ONE").replace("six", "SIX"));
});

test("poll: a deleted file keeps its buffer and offers Save as", async () => {
  const { session, view, disk, opens } = await opened({ "a.txt": BASE });
  view.type(`${BASE}mine\n`);
  disk.delete("a.txt");
  await session.poll();
  assert.equal(session.snapshot().banner.kind, "deleted");
  assert.equal(view.get(), `${BASE}mine\n`);
  assert.equal(await session.saveAs("b.txt"), "saved");
  assert.equal(disk.get("b.txt"), `${BASE}mine\n`);
  assert.deepEqual(opens, ["b.txt"]);
  assert.equal(session.needsCloseConfirm(), false, "the buffer reached disk under the new name");
});

test("save on a deleted file recreates it at the same path (expected null)", async () => {
  const { session, view, disk, bridge } = await opened({ "a.txt": BASE });
  view.type("again\n");
  disk.delete("a.txt");
  await session.poll();
  assert.equal(await session.save(), "saved");
  assert.equal(disk.get("a.txt"), "again\n");
  assert.equal(bridge.callsOf("file.save").at(-1).body.expected_disk_revision, null);
  assert.equal(session.snapshot().banner, null);
});

test("E_READ_ONLY from the daemon turns the editor read-only", async () => {
  const { session, view } = await opened({ "a.txt": BASE }, "a.txt", { disk: { readOnly: true } });
  view.type("x");
  assert.equal(await session.save(), "readonly");
  assert.equal(session.snapshot().mode, "readonly");
});

test("drafts: flush keeps the buffer, reopen offers restore, save deletes it", async () => {
  const storage = new MemoryStorage();
  const drafts = new DraftStore(storage);
  const first = await opened({ "a.txt": BASE }, "a.txt", { drafts });
  first.view.type(`${BASE}draft\n`);
  first.session.edited();
  first.session.flushDraft();
  assert.equal(drafts.find(ROOT, "a.txt").base_revision, rev(BASE));
  first.session.dispose();

  const second = new EditorSession(first.bridge, ROOT, "a.txt", { drafts, newId, setTimer: () => 0, clearTimer: () => {} });
  const view = host();
  second.attach(view);
  await second.open();
  assert.deepEqual({ ...second.snapshot().banner, savedAt: 0 }, { kind: "draft", savedAt: 0, stale: false });
  assert.equal(await second.save(), "blocked", "the restore offer is answered first");
  second.restoreDraft();
  assert.equal(view.get(), `${BASE}draft\n`);
  assert.equal(second.snapshot().dirty, true);
  assert.equal(await second.save(), "saved");
  assert.equal(storage.length, 0, "a saved draft is deleted");
});

test("drafts: a draft from an older disk version restores into a blocking conflict", async () => {
  const drafts = new DraftStore(new MemoryStorage());
  drafts.put(ROOT, "a.txt", rev("old\n"), "my draft\n", 5);
  const { session, view, disk } = await opened({ "a.txt": BASE }, "a.txt", { drafts });
  assert.equal(session.snapshot().banner.stale, true);
  session.restoreDraft();
  assert.equal(view.get(), "my draft\n");
  assert.equal(session.snapshot().banner.blocking, true);
  assert.equal(await session.save(), "blocked");
  assert.equal(disk.get("a.txt"), BASE);
  session.discardDraft();
  assert.equal(drafts.find(ROOT, "a.txt"), null);
});

test("drafts: discard and revert delete the draft; a clean buffer leaves none", async () => {
  const { session, view, drafts } = await opened({ "a.txt": BASE });
  view.type("x");
  session.flushDraft();
  assert.ok(drafts.find(ROOT, "a.txt"));
  session.revert();
  assert.equal(view.get(), BASE);
  assert.equal(drafts.find(ROOT, "a.txt"), null);
  session.flushDraft();
  assert.equal(drafts.find(ROOT, "a.txt"), null);
});

test("the typing pause schedules a draft flush after about 1 s", async () => {
  const fake = fakeDisk({ files: { "a.txt": BASE } });
  const drafts = new DraftStore(new MemoryStorage());
  const timers = [];
  const session = new EditorSession(fake.bridge, ROOT, "a.txt", { drafts, newId, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; }, clearTimer: () => {} });
  const view = host();
  session.attach(view);
  await session.open();
  view.type("typed");
  session.edited();
  assert.equal(timers.at(-1).ms, 1000);
  assert.equal(drafts.find(ROOT, "a.txt"), null);
  timers.at(-1).fn();
  assert.equal(drafts.find(ROOT, "a.txt").text, "typed");
});

test("needsCloseConfirm is true only for an unsaved editable buffer", async () => {
  const { session, view } = await opened({ "a.txt": BASE });
  assert.equal(session.needsCloseConfirm(), false);
  view.type("changed");
  assert.equal(session.needsCloseConfirm(), true);
  await session.save();
  assert.equal(session.needsCloseConfirm(), false);
});

test("a disposed session revives on open (remount with the same state)", async () => {
  const { session, view } = await opened({ "a.txt": BASE });
  let ticks = 0;
  session.subscribe(() => { ticks += 1; });
  session.dispose();
  await session.open();
  assert.ok(ticks > 0, "listeners still hear updates after reopening");
  assert.equal(session.snapshot().phase, "ready");
  view.type("x");
  session.edited();
  assert.equal(session.snapshot().dirty, true);
});

// ---- KAI-091 lane 5 review fixes (evidence/reviews/lane5) -------------------

/** A second session on the same fake disk and draft store (a relaunch). */
async function reopen(fake, drafts, path = "a.txt") {
  const session = new EditorSession(fake.bridge, ROOT, path, { drafts, newId, setTimer: () => 0, clearTimer: () => {} });
  const view = host();
  session.attach(view);
  await session.open();
  return { session, view };
}

test("review 1: a restored stale draft keeps its original base revision across flushes and relaunches", async () => {
  const drafts = new DraftStore(new MemoryStorage());
  const first = await opened({ "a.txt": "one\ntwo\nthree\n" }, "a.txt", { drafts });
  first.view.type("ONE\ntwo\nthree\n");
  first.session.edited();
  first.session.flushDraft();
  first.session.dispose(); // crash with a draft at R1
  first.disk.set("a.txt", "one\ntwo\nthree\nAGENT LINE\n"); // the agent writes R2

  const second = await reopen(first, drafts);
  assert.equal(second.session.snapshot().banner.stale, true);
  second.session.restoreDraft();
  assert.equal(second.session.snapshot().banner.blocking, true);
  second.session.flushDraft(); // blur
  second.session.dispose(); // quit without resolving
  assert.equal(drafts.find(ROOT, "a.txt").base_revision, rev("one\ntwo\nthree\n"), "the draft is not relabelled to R2");

  const third = await reopen(first, drafts);
  assert.equal(third.session.snapshot().banner.stale, true, "the relaunch still sees a stale draft");
  third.session.restoreDraft();
  assert.equal(third.session.snapshot().banner.blocking, true);
  assert.equal(await third.session.save(), "blocked");
  assert.equal(first.disk.get("a.txt"), "one\ntwo\nthree\nAGENT LINE\n", "the agent's line survives");
  third.session.takeDisk();
  third.session.flushDraft();
  assert.equal(drafts.find(ROOT, "a.txt"), null, "resolving the conflict ends the pinned base");
});

test("review 2: the draft offer locks edits, survives a disk change, and keeps drafts working after it is answered", async () => {
  const drafts = new DraftStore(new MemoryStorage());
  const first = await opened({ "a.txt": "one\ntwo\nthree\n" }, "a.txt", { drafts });
  first.view.type("old draft\ntwo\nthree\n");
  first.session.edited();
  first.session.flushDraft();
  first.session.dispose();

  const { session, view } = await reopen(first, drafts);
  assert.equal(session.snapshot().banner.kind, "draft");
  session.edited(); // an edit event while the offer shows is ignored (the view is read-only then)
  assert.equal(session.snapshot().dirty, false);
  assert.equal(await session.save(), "blocked");
  assert.match(session.snapshot().notice.text, /Restore or discard the unsaved draft first/);
  first.disk.set("a.txt", "AGENT\ntwo\nthree\n");
  await session.poll();
  assert.equal(session.snapshot().banner.kind, "draft", "the offer stays after a silent reload");
  assert.equal(session.snapshot().banner.stale, true);
  assert.equal(view.get(), "AGENT\ntwo\nthree\n");
  assert.equal(drafts.find(ROOT, "a.txt").text, "old draft\ntwo\nthree\n", "the unanswered draft is kept");
  session.discardDraft();
  view.type("AGENT\ntwo\nthree\nNEW TYPING\n");
  session.edited();
  session.flushDraft();
  assert.equal(drafts.find(ROOT, "a.txt").text, "AGENT\ntwo\nthree\nNEW TYPING\n", "drafts resume once the offer is answered");
});

test("review 4: a blocking conflict keeps the disk version the user saw; Keep mine re-raises a newer write", async () => {
  const { session, view, disk } = await opened({ "a.txt": "a\nb\nc\n" });
  view.type("a\nMINE\nc\n");
  session.edited();
  disk.set("a.txt", "a\nAGENT1\nc\n");
  assert.equal(await session.save(), "conflict");
  disk.set("a.txt", "a\nAGENT1\nc\nAGENT2 important\n");
  await session.poll();
  assert.equal(session.snapshot().banner.theirs, "a\nAGENT1\nc\n", "the banner does not swap silently");
  assert.match(session.snapshot().notice.text, /changed again on disk/);
  assert.equal(await session.keepMine(), "conflict");
  assert.equal(disk.get("a.txt"), "a\nAGENT1\nc\nAGENT2 important\n", "the unseen write survives");
  assert.equal(session.snapshot().banner.theirs, "a\nAGENT1\nc\nAGENT2 important\n", "the newest version is now shown");
  assert.equal(await session.keepMine(), "saved", "Keep mine over a version the user has seen");
  assert.equal(disk.get("a.txt"), "a\nMINE\nc\n");
});

test("review 5: E_READ_ONLY on save keeps the text as unsaved work (draft, close prompt, Save copy)", async () => {
  const drafts = new DraftStore(new MemoryStorage());
  const { session, view } = await opened({ "a.txt": "x\n" }, "a.txt", { drafts, disk: { readOnly: true } });
  view.type("typed\n");
  session.edited();
  assert.equal(await session.save(), "readonly");
  const s = session.snapshot();
  assert.equal(s.mode, "readonly");
  assert.equal(s.banner.kind, "refused");
  assert.equal(view.get(), "typed\n", "the typed text stays in the editor");
  assert.equal(session.needsCloseConfirm(), true, "closing still asks");
  assert.equal(drafts.find(ROOT, "a.txt").text, "typed\n", "the text is kept as a draft");
  session.flushDraft();
  assert.equal(drafts.find(ROOT, "a.txt").text, "typed\n");
});

test("review 5: Save copy after a refused save writes the text beside the file", async () => {
  const fake = fakeDisk({ files: { "a.txt": "x\n" } });
  const drafts = new DraftStore(new MemoryStorage());
  let refuse = true;
  fake.hooks.beforeSave = (body) => { if (refuse && body.path === "a.txt") throw kspError("E_READ_ONLY", "refused for the test", {}); };
  const session = new EditorSession(fake.bridge, ROOT, "a.txt", { drafts, newId, setTimer: () => 0, clearTimer: () => {} });
  const view = host();
  session.attach(view);
  await session.open();
  view.type("typed\n");
  assert.equal(await session.save(), "readonly");
  refuse = false;
  assert.equal(await session.saveCopy(), "saved");
  assert.equal(fake.disk.get("a.mine.txt"), "typed\n");
  assert.equal(session.needsCloseConfirm(), false);
  assert.equal(drafts.find(ROOT, "a.txt"), null);
});

test("review 6: a bare carriage return opens read-only so a save cannot split lines", async () => {
  const { session } = await opened({ "a.txt": "progress\r50%\rdone\n" });
  assert.equal(session.snapshot().mode, "readonly");
  assert.match(session.snapshot().readOnlyReason, /Bare carriage returns/);
  assert.equal(await session.save(), "readonly");
  const crlf = await opened({ "b.txt": "a\r\nb\r\n" }, "b.txt");
  assert.equal(crlf.session.snapshot().mode, "edit", "CRLF files stay editable");
});

test("review nit 7: a poll whose read spans a save does not reload pre-save text", async () => {
  const { session, view, disk, hooks } = await opened({ "a.txt": "a\nb\nc\n" });
  disk.set("a.txt", "a\nb\nc\nAGENT\n");
  let release;
  let held = false;
  hooks.afterRead = async () => { if (!held) { held = true; await new Promise((r) => { release = r; }); } };
  const polling = session.poll();
  await new Promise((r) => setTimeout(r, 5));
  hooks.afterRead = null;
  view.type("USER\nb\nc\n");
  session.edited();
  assert.equal(await session.save(), "merged");
  const saved = disk.get("a.txt");
  release();
  await polling;
  assert.equal(view.get(), saved, "the buffer still shows what was saved");
  assert.equal(session.snapshot().dirty, false);
  assert.equal(session.baseRevision, rev(saved));
});

test("review nit 9: a deleted clean buffer asks before closing", async () => {
  const { session, disk } = await opened({ "a.txt": BASE });
  disk.delete("a.txt");
  await session.poll();
  assert.equal(session.snapshot().dirty, true);
  assert.equal(session.needsCloseConfirm(), true);
});

test("review nit 11: a draft that cannot be stored says so plainly", async () => {
  const full = new DraftStore({ length: 0, key: () => null, getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => {} });
  const { session, view } = await opened({ "a.txt": BASE }, "a.txt", { drafts: full });
  view.type("x");
  session.edited();
  session.flushDraft();
  assert.match(session.snapshot().notice.text, /too large, or browser storage is full/);
});
