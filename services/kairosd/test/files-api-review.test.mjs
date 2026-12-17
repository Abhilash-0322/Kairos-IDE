// Regression tests for the KAI-091 lane 2 review of a8a8835 (findings 1 to 4 and the nits).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { uuidv7 } from "@kairos/storage";
import { code, filesFixture } from "./files-helpers.mjs";

const rev = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const T = { timeout: 120_000 };
/** The response frame the server would send, for the 262,144-byte control-body cap. */
const frameBytes = (type, body) => Buffer.byteLength(JSON.stringify({ v: 1, kind: "res", id: uuidv7(), type, ok: true, body }));

test("review 1: file.list stops at 240,000 encoded bytes with truncated: true, so the frame fits the control-body cap", T, async (t) => {
  const f = await filesFixture(t);
  const dir = join(f.worktree, "src", "components");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 5_100; i += 1) writeFileSync(join(dir, `Component${String(i).padStart(4, "0")}.tsx`), "");
  const body = await f.call("file.list", { root: f.roots.workspace, path: "src/components" });
  assert.equal(body.truncated, true);
  assert.ok(body.entries.length > 1_000 && body.entries.length < 5_000, `${body.entries.length} entries`);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 240_000, `${Buffer.byteLength(JSON.stringify(body))} body bytes`);
  assert.ok(frameBytes("file.list", body) < 262_144);
  assert.equal(body.entries[0].name, "Component0000.tsx");
  // Long names hit the budget sooner and still fit.
  const deep = join(f.worktree, "n".repeat(200));
  mkdirSync(deep);
  for (let i = 0; i < 2_000; i += 1) writeFileSync(join(deep, `${"x".repeat(200)}${i}`), "");
  const long = await f.call("file.list", { root: f.roots.workspace, path: "n".repeat(200) });
  assert.equal(long.truncated, true);
  assert.ok(frameBytes("file.list", long) < 262_144);
});

test("review 2: a folder swapped for an outside symlink while a save waits on the path lock is refused, and nothing outside changes", T, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let entered;
  const inside = new Promise((resolve) => (entered = resolve));
  let first = true;
  const f = await filesFixture(t, { serviceOptions: { beforeRename: async () => { if (first) { first = false; entered(); await held; } } } });
  const outside = join(f.base, "outside");
  mkdirSync(outside);
  mkdirSync(join(f.worktree, "dir"));
  writeFileSync(join(f.worktree, "dir", "a.txt"), "same\n");
  writeFileSync(join(outside, "a.txt"), "same\n");
  const r0 = rev("same\n");
  const s1 = f.save(f.roots.workspace, "dir/a.txt", "one\n", r0).then(() => "ok", (e) => e?.error?.code);
  await inside; // s1 holds the lock in beforeRename.
  const s2 = f.save(f.roots.workspace, "dir/a.txt", "PWNED\n", r0).then(() => "ok", (e) => e?.error?.code);
  await new Promise((resolve) => setTimeout(resolve, 200)); // s2 has resolved and waits on the lock.
  renameSync(join(f.worktree, "dir"), join(f.worktree, "dir.orig"));
  symlinkSync(outside, join(f.worktree, "dir"));
  release();
  assert.equal(await s1, "E_PATH_SYMLINK");
  assert.equal(await s2, "E_PATH_SYMLINK");
  assert.equal(readFileSync(join(outside, "a.txt"), "utf8"), "same\n");
  assert.deepEqual(readdirSync(outside), ["a.txt"]);
});

test("review 2: a folder swapped for an outside symlink between resolution and open is refused on read", T, async (t) => {
  let swap = null;
  const f = await filesFixture(t, { serviceOptions: { afterResolve: async () => swap?.() } });
  const outside = join(f.base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "a.txt"), "secret\n");
  mkdirSync(join(f.worktree, "dir"));
  writeFileSync(join(f.worktree, "dir", "a.txt"), "inside\n");
  assert.equal((await f.call("file.read", { root: f.roots.workspace, path: "dir/a.txt" })).text, "inside\n");
  swap = () => {
    swap = null;
    renameSync(join(f.worktree, "dir"), join(f.worktree, "dir.orig"));
    symlinkSync(outside, join(f.worktree, "dir"));
  };
  await assert.rejects(f.call("file.read", { root: f.roots.workspace, path: "dir/a.txt" }), code("E_PATH_SYMLINK"));
});

test("review 3: listing 5,100 entries keeps the event loop responsive", T, async (t) => {
  const f = await filesFixture(t);
  mkdirSync(join(f.worktree, "many"));
  for (let i = 0; i < 5_100; i += 1) writeFileSync(join(f.worktree, "many", `Entry ${i} ${"é".repeat(i % 7)}.md`), "");
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const at = performance.now();
    maxGap = Math.max(maxGap, at - last);
    last = at;
  }, 1);
  const body = await f.call("file.list", { root: f.roots.workspace, path: "many" });
  clearInterval(timer);
  assert.ok(body.entries.length > 0);
  // One Intl.Collator sorts 5,100 names in a few ms; a per-call localeCompare took seconds.
  assert.ok(maxGap < 1_000, `event loop held ${maxGap.toFixed(0)} ms`);
});

test("review 4: file.save refuses a file over 16 MiB from its size, without reading it", T, async (t) => {
  const f = await filesFixture(t);
  const path = join(f.worktree, "huge.log");
  writeFileSync(path, "");
  truncateSync(path, 300 * 1024 * 1024); // Sparse: reading it whole would allocate 300 MiB.
  const before = process.memoryUsage().arrayBuffers;
  await assert.rejects(f.save(f.roots.workspace, "huge.log", "x", null), code("E_READ_ONLY", (e) => e.details.reason === "size"));
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024);
});

test("review 4: paging a plain-tier file reuses the first read's facts and still sees a change", T, async (t) => {
  const f = await filesFixture(t);
  const path = join(f.worktree, "plain.txt");
  const bytes = Buffer.from("line of text\n".repeat(300_000)); // About 3.7 MiB.
  writeFileSync(path, bytes);
  const first = await f.call("file.read", { root: f.roots.workspace, path: "plain.txt" });
  const second = await f.call("file.read", { root: f.roots.workspace, path: "plain.txt", offset: first.length });
  assert.equal(second.disk_revision, rev(bytes));
  assert.equal(second.text, bytes.subarray(second.offset, second.offset + second.length).toString("utf8"));
  const changed = Buffer.concat([bytes, Buffer.from("tail\r\n")]);
  writeFileSync(path, changed);
  const third = await f.call("file.read", { root: f.roots.workspace, path: "plain.txt", offset: first.length });
  assert.equal(third.disk_revision, rev(changed));
  assert.equal(third.eol, "mixed");
});

test("review nits: long names save through a short temp name; viewer windows keep 4-byte characters; tiny BOM windows progress", { timeout: 180_000 }, async (t) => {
  const f = await filesFixture(t);
  const name = `${"n".repeat(240)}.md`;
  writeFileSync(join(f.worktree, name), "x\n");
  await f.save(f.roots.workspace, name, "y\n", rev("x\n"));
  assert.equal(readFileSync(join(f.worktree, name), "utf8"), "y\n");
  assert.deepEqual(readdirSync(f.worktree).filter((n) => n.endsWith(".tmp")), []);

  writeFileSync(join(f.worktree, "emoji.txt"), Buffer.from("\u{1F600}".repeat((17 * 1024 * 1024) / 4)));
  for (const [offset, length] of [[1, 5], [4, 5], [4, 8], [3, 1]]) {
    const read = await f.call("file.read", { root: f.roots.workspace, path: "emoji.txt", offset, length });
    assert.equal(read.tier, "viewer");
    assert.equal(read.encoding, "utf-8", `offset ${offset} length ${length}`);
    assert.ok(read.length > 0 && read.length % 4 === 0 && read.offset % 4 === 0, `${read.offset}+${read.length}`);
    assert.equal(read.text, "\u{1F600}".repeat(read.length / 4));
  }

  writeFileSync(join(f.worktree, "bom.txt"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("abc")]));
  for (const length of [1, 2]) {
    let offset = 0;
    let text = "";
    for (let step = 0; step < 10 && offset < 6; step += 1) {
      const page = await f.call("file.read", { root: f.roots.workspace, path: "bom.txt", offset, length });
      assert.ok(page.length > 0, `length ${length} made no progress at ${offset}`);
      text += page.text;
      offset = page.offset + page.length;
    }
    assert.equal(text, "abc");
  }
});

test("review nits: one refused path answers in its own file.stat entry; a primary-checkout workspace is read-only", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.worktree, "ok.md"), "ok");
  const stat = await f.call("file.stat", { root: f.roots.workspace, paths: ["ok.md", "../x.md", ".git/HEAD", "ok.md"] });
  assert.deepEqual(stat.entries.map((e) => [e.exists, e.error?.code ?? null]), [[true, null], [false, "E_PATH_TRAVERSAL"], [false, "E_PATH_TRAVERSAL"], [true, null]]);
  const agent = uuidv7();
  const workspace = uuidv7();
  const at = Date.now();
  await f.store.sql("INSERT INTO agents (id, task_id, provider, created_at, updated_at) VALUES (?, ?, 'codex', ?, ?)", agent, f.ids.task, at, at);
  await f.store.sql("INSERT INTO workspaces (id, repository_id, task_id, kind, machine_id, immutable_path, state, created_at, updated_at) VALUES (?, ?, NULL, 'primary', ?, ?, 'ready', ?, ?)", workspace, f.ids.repository, "files-machine", f.repo, at, at);
  await f.store.sql("INSERT INTO workspace_assignments (agent_id, workspace_id, assigned_at) VALUES (?, ?, ?)", agent, workspace, at);
  writeFileSync(join(f.repo, "README.md"), "repo\n");
  const root = { kind: "workspace", agent_id: agent };
  assert.equal((await f.call("file.read", { root, path: "README.md" })).text, "repo\n");
  await assert.rejects(f.save(root, "README.md", "x", rev("repo\n")), code("E_READ_ONLY", (e) => e.details.root_kind === "workspace"));
});

test("review fix regression: 16 MiB plain-tier files of one line, only newlines, or CRLFs read without failing", { timeout: 120_000 }, async (t) => {
  const f = await filesFixture(t);
  const MiB = 1024 * 1024;
  writeFileSync(join(f.worktree, "one.txt"), Buffer.alloc(16 * MiB, 0x61));
  writeFileSync(join(f.worktree, "wide.txt"), Buffer.from("é".repeat(8 * MiB)));
  writeFileSync(join(f.worktree, "nl.txt"), Buffer.alloc(16 * MiB, 0x0a));
  writeFileSync(join(f.worktree, "crlf.txt"), Buffer.from("\r\n".repeat(8 * MiB)));
  const expected = { "one.txt": ["none", true], "wide.txt": ["none", true], "nl.txt": ["lf", false], "crlf.txt": ["crlf", false] };
  for (const [name, [eol, long]] of Object.entries(expected)) {
    const read = await f.call("file.read", { root: f.roots.workspace, path: name });
    assert.equal(read.tier, "plain", name);
    assert.equal(read.eol, eol, name);
    assert.equal(read.long_lines, long, name);
    assert.ok(read.length > 0, name);
  }
});
