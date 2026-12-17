// `file.read_bytes` (KAI-122 lane H): one base64 page of a file's raw bytes for the image and PDF
// viewers. Pages, the 25 MiB cap, media types from extension plus magic bytes, the whole-file
// revision, and file.read's root and path rules; then the same through a real kairosd.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdirSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { BYTES_FILE_MAX, BYTES_PAGE_MAX, mediaTypeOf } from "../dist/files-api/index.js";
import { code, filesFixture } from "./files-helpers.mjs";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

const T = { timeout: 60_000 };
const rev = (bytes) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A PNG-headed file of `size` bytes with a NUL and every byte value in it. */
function png(size) {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) bytes[i] = (i * 31 + 7) & 0xff;
  PNG_HEAD.copy(bytes, 0);
  return bytes;
}

test("mediaTypeOf: images and PDF need extension and magic bytes to agree; SVG by extension; else octet-stream", () => {
  assert.equal(mediaTypeOf("a/shot.PNG", PNG_HEAD), "image/png");
  assert.equal(mediaTypeOf("x.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(mediaTypeOf("x.jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xdb])), "image/jpeg");
  assert.equal(mediaTypeOf("x.gif", Buffer.from("GIF89a")), "image/gif");
  assert.equal(mediaTypeOf("x.webp", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 ")])), "image/webp");
  assert.equal(mediaTypeOf("doc.pdf", Buffer.from("%PDF-1.7\n")), "application/pdf");
  assert.equal(mediaTypeOf("doc.pdf", Buffer.concat([Buffer.alloc(20, 0x20), Buffer.from("%PDF-1.4")])), "application/pdf", "a little junk before %PDF- is allowed");
  assert.equal(mediaTypeOf("icon.svg", Buffer.from("<svg/>")), "image/svg+xml");
  assert.equal(mediaTypeOf("renamed.png", Buffer.from("%PDF-1.7")), "application/octet-stream", "a renamed file is not trusted");
  assert.equal(mediaTypeOf("x.webp", Buffer.from("RIFF0000WAVE")), "application/octet-stream");
  assert.equal(mediaTypeOf("notes.txt", Buffer.from("hi")), "application/octet-stream");
  assert.equal(mediaTypeOf("dir.png/file", PNG_HEAD), "application/octet-stream", "the extension is the last segment's");
  assert.equal(mediaTypeOf(".png", PNG_HEAD), "image/png");
});

test("file.read_bytes pages a binary file: offsets, lengths, eof, base64 that round-trips, one whole-file revision", T, async (t) => {
  const f = await filesFixture(t);
  const bytes = png(BYTES_PAGE_MAX * 2 + 1000);
  mkdirSync(join(f.worktree, "evidence"));
  writeFileSync(join(f.worktree, "evidence", "shot.png"), bytes);
  const root = f.roots.workspace;
  const first = await f.call("file.read_bytes", { root, path: "evidence/shot.png" });
  assert.equal(first.path, "evidence/shot.png");
  assert.equal(first.size, bytes.length);
  assert.equal(first.offset, 0);
  assert.equal(first.length, BYTES_PAGE_MAX);
  assert.equal(first.data_base64.length, 196_608, "a full page is exactly 196,608 base64 characters");
  assert.equal(first.media_type, "image/png");
  assert.equal(first.disk_revision, rev(bytes));
  assert.equal(first.eof, false);
  assert.equal(first.too_large, false);
  assert.ok(Number.isInteger(first.mtime_ms) && first.mtime_ms > 0);
  const parts = [Buffer.from(first.data_base64, "base64")];
  let at = first.offset + first.length;
  let last = first;
  while (!last.eof) {
    last = await f.call("file.read_bytes", { root, path: "evidence/shot.png", offset: at });
    assert.equal(last.disk_revision, first.disk_revision);
    assert.equal(last.offset, at);
    parts.push(Buffer.from(last.data_base64, "base64"));
    at += last.length;
  }
  assert.equal(parts.length, 3);
  assert.equal(last.length, 1000);
  assert.ok(Buffer.concat(parts).equals(bytes), "the pages reassemble the file byte for byte");
  // A short window, a window past the end, and the empty file.
  const small = await f.call("file.read_bytes", { root, path: "evidence/shot.png", offset: 3, length: 5 });
  assert.deepEqual([...Buffer.from(small.data_base64, "base64")], [...bytes.subarray(3, 8)]);
  assert.equal(small.media_type, "image/png", "every page names the type from the head");
  const past = await f.call("file.read_bytes", { root, path: "evidence/shot.png", offset: bytes.length + 50 });
  assert.deepEqual([past.offset, past.length, past.data_base64, past.eof], [bytes.length, 0, "", true]);
  writeFileSync(join(f.worktree, "empty.png"), "");
  const empty = await f.call("file.read_bytes", { root, path: "empty.png" });
  assert.deepEqual([empty.size, empty.length, empty.eof, empty.media_type], [0, 0, true, "application/octet-stream"]);
  // The revision equals file.read's and file.stat's, so the viewer's stat poll and pages agree.
  const stat = await f.call("file.stat", { root, paths: ["evidence/shot.png"] });
  assert.equal(stat.entries[0].disk_revision, first.disk_revision);
  const read = await f.call("file.read", { root, path: "evidence/shot.png" });
  assert.equal(read.text, null, "file.read still answers text null for a binary");
  assert.equal(read.disk_revision, first.disk_revision);
  // A change between pages shows as a new revision.
  writeFileSync(join(f.worktree, "evidence", "shot.png"), png(500));
  const after = await f.call("file.read_bytes", { root, path: "evidence/shot.png", offset: BYTES_PAGE_MAX });
  assert.notEqual(after.disk_revision, first.disk_revision);
  assert.equal(after.size, 500);
});

test("file.read_bytes answers too_large with no data above 25 MiB, and serves exactly 25 MiB", T, async (t) => {
  const f = await filesFixture(t);
  const big = join(f.worktree, "huge.pdf");
  writeFileSync(big, "%PDF-1.7\n");
  truncateSync(big, BYTES_FILE_MAX + 1);
  const answer = await f.call("file.read_bytes", { root: f.roots.workspace, path: "huge.pdf" });
  assert.deepEqual(
    [answer.too_large, answer.data_base64, answer.length, answer.disk_revision, answer.size, answer.media_type, answer.eof],
    [true, "", 0, null, BYTES_FILE_MAX + 1, "application/pdf", true],
  );
  assert.ok(f.traces.some((e) => e.event === "files.read_bytes_too_large"), JSON.stringify(f.traces.slice(-3)));
  truncateSync(big, BYTES_FILE_MAX);
  const edge = await f.call("file.read_bytes", { root: f.roots.workspace, path: "huge.pdf", offset: BYTES_FILE_MAX - 10 });
  assert.deepEqual([edge.too_large, edge.length, edge.eof], [false, 10, true]);
});

test("file.read_bytes keeps file.read's rules: roots, traversal, .git, symlinks out of the root, folders, missing files, bad windows", T, async (t) => {
  const f = await filesFixture(t);
  writeFileSync(join(f.support, "tasks", f.key, "shot.gif"), "GIF89a....");
  const task = await f.call("file.read_bytes", { root: f.roots.task, path: "shot.gif" });
  assert.equal(task.media_type, "image/gif");
  assert.equal(Buffer.from(task.data_base64, "base64").toString(), "GIF89a....");
  const root = f.roots.workspace;
  await assert.rejects(f.call("file.read_bytes", { root, path: "../outside.png" }), code("E_PATH_TRAVERSAL"));
  await assert.rejects(f.call("file.read_bytes", { root, path: "/etc/hosts" }), code("E_PATH_TRAVERSAL"));
  mkdirSync(join(f.worktree, ".git"), { recursive: true });
  writeFileSync(join(f.worktree, ".git", "x.png"), PNG_HEAD);
  await assert.rejects(f.call("file.read_bytes", { root, path: ".git/x.png" }), code("E_PATH_TRAVERSAL"));
  const outside = join(f.base, "secret.png");
  writeFileSync(outside, PNG_HEAD);
  symlinkSync(outside, join(f.worktree, "link.png"));
  await assert.rejects(f.call("file.read_bytes", { root, path: "link.png" }), code("E_PATH_SYMLINK"));
  mkdirSync(join(f.worktree, "folder.png"));
  await assert.rejects(f.call("file.read_bytes", { root, path: "folder.png" }), code("E_INVALID_ARGUMENT"));
  await assert.rejects(f.call("file.read_bytes", { root, path: "gone.png" }), code("E_NOT_FOUND"));
  await assert.rejects(f.call("file.read_bytes", { root: { kind: "task", task_id: uuidv7() }, path: "a.png" }), code("E_NOT_FOUND"));
});

test("kairosd serves file.read_bytes on the desktop role: strict schema, frames under the control cap, wire refusals", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const project = await c.request("project.create", { command_id: uuidv7(), name: "Bytes wire" });
  assert.equal(project.ok, true, JSON.stringify(project));
  const root = { kind: "project", project_id: project.body.project_id };
  const folder = join(support, "projects", project.body.project_id);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const bytes = png(BYTES_PAGE_MAX + 77);
  writeFileSync(join(folder, "diagram.png"), bytes);
  const first = await c.request("file.read_bytes", { root, path: "diagram.png" });
  assert.equal(first.ok, true, JSON.stringify(first).slice(0, 300));
  assert.ok(Buffer.byteLength(JSON.stringify(first.body)) < 262_144, "a full page fits one control body");
  const second = await c.request("file.read_bytes", { root, path: "diagram.png", offset: first.body.length });
  assert.equal(second.body.eof, true);
  assert.ok(Buffer.concat([Buffer.from(first.body.data_base64, "base64"), Buffer.from(second.body.data_base64, "base64")]).equals(bytes));
  const traversal = await c.request("file.read_bytes", { root, path: "../../run/ksp.token" });
  assert.equal(traversal.error.code, "E_PATH_TRAVERSAL");
  assert.deepEqual(c.violations, []);
  const lax = await ksp.KspClient.connect(socketPath(support), { strict: false });
  t.after(() => lax.close());
  await lax.hello({ token, role: "desktop", capabilities: [] });
  const tooLong = await lax.request("file.read_bytes", { root, path: "diagram.png", length: BYTES_PAGE_MAX + 1 });
  assert.equal(tooLong.error.code, "E_SCHEMA");
  const negative = await lax.request("file.read_bytes", { root, path: "diagram.png", offset: -1 });
  assert.equal(negative.error.code, "E_SCHEMA");
});
