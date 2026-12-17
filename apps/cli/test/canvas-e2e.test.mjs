// M19-C1 (KAI-116, docs/modules/m19-canvas.md section 9): the canvas loop end to end against a
// real kairosd. An agent stand-in runs the real `kairos` binary as a child process (canvas open,
// then canvas await in the background, as an agent's shell would); a desktop stand-in speaks KSP
// as the workbench canvas panel does (watch, read, upload, feedback). The await must print the
// structured JSON items, with the Save and Finish export paths, and the agent's reply must reach
// the desktop's transcript.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT, canvasKeyOf, run } from "@kairos/cli";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { socketPath, startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";

const CLI = fileURLToPath(new URL("../dist/main.js", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The agent stand-in: the real CLI binary in a child process, like an agent's tool shell. */
function agent(support, args) {
  const child = spawn(process.execPath, [CLI, "canvas", ...args, "--support", support], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, KAIROS_CANVAS_AGENT: "Agent stand-in", KAIROS_REPORT_TOKEN: "" } });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, out, err })));
  return { child, done };
}

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) } });
  return { code, out, err };
}

/** The desktop stand-in's Save and Finish / Apply: upload the editor's export, then queue the item. */
async function sendExport(c, key, kind, html, edits, text) {
  const bytes = Buffer.from(JSON.stringify({ html, edits }), "utf8");
  const uploadId = randomUUID();
  const count = Math.ceil(bytes.length / 147_456);
  for (let i = 0; i < count; i += 1) {
    const chunk = await c.request("canvas.upload", { task: "PROTO-1", key, upload_id: uploadId, index: i, count, data_base64: bytes.subarray(i * 147_456, (i + 1) * 147_456).toString("base64") });
    assert.equal(chunk.ok, true, JSON.stringify(chunk.error));
  }
  const sent = await c.request("canvas.feedback", { command_id: uuidv7(), task: "PROTO-1", key, items: [{ kind, text, edits, viewport: { preset: "mobile", width: 393, height: 852 } }], upload: { upload_id: uploadId, sha256: sha(bytes), bytes: bytes.length } });
  assert.equal(sent.ok, true, JSON.stringify(sent.error));
  return sent.body;
}

async function until(read, predicate, what) {
  for (let i = 0; i < 200; i += 1) {
    const value = await read();
    if (predicate(value)) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("M19-C1: an agent stand-in opens and awaits; the desktop applies edits, chats, and saves; the agent receives the JSON", { timeout: 120_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const project = await command(support, ["project", "create", "--name", "Canvas E2E", "--json"]);
  assert.equal(project.code, EXIT.ok, project.err);
  const projectId = JSON.parse(project.out).response.body.project_id;
  assert.equal((await command(support, ["task", "create", "--project", projectId, "--title", "Login screen", "--key", "PROTO-1"])).code, EXIT.ok);
  // Outside the support folder, whose files the library refuses.
  const folder = mkdtempSync(join(tmpdir(), "kairos-canvas-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const mockup = join(realpathSync(folder), "login.html");
  writeFileSync(mockup, "<!doctype html><html><head><title>Login</title></head><body><h1>Sign in</h1><button>Go</button></body></html>\n");

  // 1. The agent opens the mockup.
  const opened = await agent(support, ["open", mockup, "--viewport", "mobile", "--title", "Login screen", "--task", "PROTO-1"]).done;
  assert.equal(opened.code, 0, opened.err);
  const open = JSON.parse(opened.out);
  assert.equal(open.status, "open");
  assert.equal(open.key, canvasKeyOf(mockup));
  assert.equal(open.task, "PROTO-1");
  assert.equal(open.viewport, "mobile");
  assert.match(open.next_step, /kairos canvas await/);

  // The desktop stand-in: the canvas panel's KSP calls.
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true, timeoutMs: 30_000 });
  t.after(() => c.close());
  await c.hello({ token, role: "desktop", capabilities: [] });
  const key = open.key;
  const listed = await c.request("canvas.list", { task: "PROTO-1" });
  assert.deepEqual(listed.body.sessions.map((s) => [s.key, s.title, s.presence]), [[key, "Login screen", "waiting"]]);
  const page = await c.request("canvas.read", { task: "PROTO-1", key });
  assert.match(Buffer.from(page.body.data_base64, "base64").toString("utf8"), /<h1>Sign in<\/h1>/);

  // 2. The agent awaits in the background; the panel sees it listening.
  const first = agent(support, ["await", mockup, "--task", "PROTO-1"]);
  await until(async () => (await c.request("canvas.get", { task: "PROTO-1", key })).body.session.presence, (p) => p === "listening", "the agent to listen");

  // 3. The user applies one edit and chats; the agent receives the edits item as JSON.
  const edits = [{ kind: "text", selector: "h1", tag: "h1", snippet: "Sign in", before: "Sign in", after: "Welcome back" }];
  await sendExport(c, key, "edits", "<!doctype html><h1>Welcome back</h1><button>Go</button>", edits, "Friendlier header");
  const got = await first.done;
  assert.equal(got.code, 0, got.err);
  const applied = JSON.parse(got.out);
  assert.equal(applied.status, "feedback");
  assert.deepEqual(applied.items.map((i) => [i.id, i.kind, i.text, i.editCount]), [["fb-1", "edits", "Friendlier header", 1]]);
  assert.equal(applied.items[0].exportPath, join(realpathSync(folder), "login.edited.html"));
  assert.match(applied.next_step, /Rewrite the mockup file from .*login\.edited\.html/);

  // 4. The agent rewrites the mockup, replies, and awaits again; the user chats, then saves.
  writeFileSync(mockup, readFileSync(applied.items[0].exportPath, "utf8"));
  const second = agent(support, ["await", mockup, "--task", "PROTO-1", "--reply", "Applied your header text."]);
  const transcript = await until(async () => (await c.request("canvas.get", { task: "PROTO-1", key })).body.session, (s) => s.chat.some((e) => e.role === "agent") && s.presence === "listening", "the agent's reply");
  assert.deepEqual(transcript.chat.map((e) => [e.role, e.text]), [["user", "Applied 1 edit to the preview: Friendlier header"], ["agent", "Applied your header text."]]);
  const finalEdits = [{ kind: "style", selector: "button", tag: "button", snippet: "Go", property: "background-color", before: "", after: "rgb(34, 197, 94)" }];
  const finishHtml = "<!doctype html><h1>Welcome back</h1><button style=\"background-color: rgb(34, 197, 94)\">Go</button>";
  const finished = await sendExport(c, key, "finish", finishHtml, finalEdits, "Looks right");
  assert.equal(finished.session.status, "ended");

  // 5. The agent receives the finish item: structured JSON with the export paths.
  const result = await second.done;
  assert.equal(result.code, 0, result.err);
  const finish = JSON.parse(result.out);
  assert.equal(finish.status, "feedback");
  assert.equal(finish.sessionEnded, true);
  assert.equal(finish.endedBy, "user");
  assert.equal(finish.items.length, 1);
  const item = finish.items[0];
  assert.deepEqual([item.id, item.kind, item.text, item.editCount], ["fb-2", "finish", "Looks right", 1]);
  assert.deepEqual(item.viewport, { preset: "mobile", width: 393, height: 852 });
  assert.equal(readFileSync(item.exportPath, "utf8"), finishHtml);
  assert.deepEqual(JSON.parse(readFileSync(item.editsPath, "utf8")).edits, finalEdits);
  assert.deepEqual(item.pendingEdits, ['set background-color on button <button> "Go" to rgb(34, 197, 94) (was unset)']);
  assert.equal(item.library.status, "committed", JSON.stringify(item.library));
  const saved = await c.request("library.get", { artifact_id: item.library.artifact_id, content: true });
  assert.equal(saved.body.artifact.kind, "prototype");
  assert.equal(Buffer.from(saved.body.content_base64, "base64").toString("utf8"), finishHtml, "the library holds the finished page");
  assert.match(finish.next_step, /Save and Finish.*login\.edited\.html/);

  // 6. Nothing is left: a third await reports the end at once, and the session file holds it all.
  const third = await agent(support, ["await", mockup, "--task", "PROTO-1"]).done;
  assert.equal(JSON.parse(third.out).status, "ended");
  const file = JSON.parse(readFileSync(join(support, "tasks", "PROTO-1", "canvas", `${key}.json`), "utf8"));
  assert.equal(file.pending.length, 0);
  assert.equal(file.delivered_through, 2);
  assert.deepEqual(c.violations, []);
});

test("KAI-119 C2: kairos canvas browser prints a loopback link whose page reaches the agent's await", { timeout: 120_000 }, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const project = await command(support, ["project", "create", "--name", "Canvas browser", "--json"]);
  const projectId = JSON.parse(project.out).response.body.project_id;
  assert.equal((await command(support, ["task", "create", "--project", projectId, "--title", "Browser canvas", "--key", "PROTO-2"])).code, EXIT.ok);
  const folder = join(support, "work");
  mkdirSync(folder, { recursive: true });
  const mockup = join(realpathSync(folder), "card.html");
  writeFileSync(mockup, "<!doctype html><html><head><title>Card</title></head><body><h1>Card</h1></body></html>\n");
  assert.equal((await agent(support, ["open", mockup, "--task", "PROTO-2"]).done).code, 0);

  // --no-open: print the link only (the test opens no browser).
  const printed = await agent(support, ["browser", mockup, "--task", "PROTO-2", "--no-open"]).done;
  assert.equal(printed.code, 0, printed.err);
  const link = JSON.parse(printed.out);
  assert.equal(link.status, "ok");
  assert.equal(link.key, canvasKeyOf(mockup));
  assert.equal(link.opened, undefined);
  assert.match(link.url, /^http:\/\/127\.0\.0\.1:[0-9]+\/canvas\/b\/[A-Za-z0-9_-]{43}\/$/);
  const usage = await command(support, ["canvas", "browser"]);
  assert.equal(usage.code, EXIT.usage, "browser takes one <file.html>");

  // The page's own API, as shell.js calls it: a chat reaches the agent's await.
  const origin = new URL(link.url).origin;
  const shell = await fetch(link.url);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /\/canvas\/static\/shell\.js/);
  const waiting = agent(support, ["await", mockup, "--task", "PROTO-2"]);
  const sent = await fetch(`${link.url}api/feedback`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ command_id: uuidv7(), items: [{ kind: "chat", text: "From the browser" }] }) });
  const answer = await sent.json();
  assert.equal(answer.ok, true, JSON.stringify(answer));
  const got = await waiting.done;
  assert.equal(got.code, 0, got.err);
  assert.deepEqual(JSON.parse(got.out).items.map((i) => [i.kind, i.text]), [["chat", "From the browser"]]);
});
