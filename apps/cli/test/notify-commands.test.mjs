// `kairos notify` (KAI-156) against a real in-process kairosd: flag parsing and usage errors
// before anything connects, the receipted attention.notify mutation (a retry with the same
// command_id never raises a second record), the attached Markdown copied into the task folder,
// the agent-shell path (KAIROS_REPORT_TOKEN names the agent; another task is refused), and the
// exact argv and JSON reading the ECC PR bot uses (pr-bot/lib/kairos.mjs hasNotify and notify).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, NOTIFY_USAGE, parseAutoClear, run, USAGE } from "@kairos/cli";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { client, socketPath, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const opts = { timeout: 120_000 };
const COMMAND_ID = () => {
  const ms = Date.now().toString(16).padStart(12, "0");
  return `${ms.slice(0, 8)}-${ms.slice(8, 12)}-7abc-8def-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
};

async function kairosIn(support, args, env = {}) {
  let out = "";
  let err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, sleep: () => Promise.resolve() });
  return { code, out, err, json: () => JSON.parse(out.trim().split("\n").pop()) };
}

async function withKairosd(t, body) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 2 });
  const tokens = new Map();
  const daemon = await startDaemon({ runtimeTokens: { runtimeToken: (hash) => tokens.get(hash) ?? null }, support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true });
  try {
    const token = client.readToken(support);
    const deadline = Date.now() + 15_000;
    let ksp;
    for (;;) {
      try {
        ksp = (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client;
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
    const reportEnv = (index, name = `cli-notify-${index}`) => {
      const agent = seed.agents[index];
      tokens.set(sha(name), { kind: "report", task_id: agent.task_id, agent_id: agent.agent_id, session_id: seed.sessions[index], runtime_epoch: 1 });
      return { KAIROS_REPORT_TOKEN: name };
    };
    try {
      await body({ support, seed, ksp, kairos: (args, env) => kairosIn(support, args, env), reportEnv });
    } finally {
      ksp.close();
    }
  } finally {
    daemon.stop();
    await daemon.stopped;
  }
}

function report(support, name = "REPORT.md", text = "# Report\n\n**BLUF:** all green.\n") {
  const dir = join(support, "..", `notify-src-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text);
  return { path, text };
}

test("usage lists kairos notify, and `kairos notify --help` passes the ECC bot's hasNotify check", async () => {
  assert.ok(USAGE.includes(NOTIFY_USAGE));
  // KAI-155: --task is optional in an agent's tool shell, which defaults it to the agent's own task.
  assert.match(NOTIFY_USAGE, /kairos notify \[--task <KEY\|task_id>\] --title <text> --body <text> \[--file /);
  // pr-bot/lib/kairos.mjs hasNotify: exit 0, "notify" in the output, nothing unknown or project usage on stderr.
  let out = "";
  let err = "";
  const code = await run(["notify", "--help"], { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: {} });
  assert.equal(code, EXIT.ok);
  assert.match(out + err, /notify/);
  assert.doesNotMatch(err, /unknown|usage: kairos project/i);
});

test("usage errors exit 2 before connecting: missing flags, a relative, non-.md, missing, or non-UTF-8 file", async (t) => {
  const support = tempSupport(t); // No kairosd and no token: a usage error must never reach either.
  const src = report(support);
  const cases = [
    [["notify", "--title", "t", "--body", "b"], /--task <KEY\|task_id> is required outside an agent's tool shell/],
    [["notify", "--task", "ABC-1", "--body", "b"], /--title is required/],
    [["notify", "--task", "ABC-1", "--title", "  ", "--body", "b"], /--title is required/],
    [["notify", "--task", "ABC-1", "--title", "t"], /--body is required/],
    [["notify", "--task", "ABC-1", "--title", "x".repeat(201), "--body", "b"], /over 200/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", "REPORT.md"], /absolute path/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", src.path.replace(/\.md$/, ".txt")], /Markdown \(\.md\)/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", join(src.path, "..", "absent.md")], /does not exist/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", join(src.path, "..")], /Markdown|regular file/],
    [["notify", "extra", "--task", "ABC-1", "--title", "t", "--body", "b"], /flags only/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--auto-clear", "0m"], /between 1m and 30d/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--auto-clear", "31d"], /between 1m and 30d/],
    [["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--auto-clear", "soon"], /<N>\[m\|h\|d\] or off/],
  ];
  for (const [argv, pattern] of cases) {
    const r = await kairosIn(support, argv);
    assert.equal(r.code, EXIT.usage, `${argv.join(" ")}: ${r.err}`);
    assert.match(r.err, pattern, argv.join(" "));
  }
  const binary = join(src.path, "..", "bin.md");
  writeFileSync(binary, Buffer.from([0x23, 0xff, 0xfe, 0x0a]));
  const r = await kairosIn(support, ["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", binary]);
  assert.equal(r.code, EXIT.usage);
  assert.match(r.err, /not UTF-8/);
  const big = join(src.path, "..", "big.md");
  writeFileSync(big, "x".repeat(196_609));
  assert.match((await kairosIn(support, ["notify", "--task", "ABC-1", "--title", "t", "--body", "b", "--file", big])).err, /at most 196608/);
});

test("the ECC bot's exact call raises one task-scoped notice, copies the file, and a retry never notifies twice", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, ksp, kairos }) => {
    const key = seed.tasks[0].key;
    const src = report(support);
    const id = COMMAND_ID();
    // pr-bot/lib/kairos.mjs notify(): ["notify", "--task", KEY, "--title", t, "--body", b, "--file", path] + withJsonFlag.
    const argv = ["notify", "--task", key, "--title", "ECC PR bot 2026-12-07", "--body", "3 merged, 1 held.", "--file", src.path, "--json"];
    const first = await kairos([...argv, "--command-id", id]);
    assert.equal(first.code, EXIT.ok, first.err);
    const parsed = first.json(); // runKairos parses the last stdout line.
    assert.equal(parsed.response.ok, true, "runKairos reads ok from response.ok");
    const body = parsed.response.body;
    assert.equal(body.scope, "task");
    assert.equal(body.agent_id, null);
    assert.equal(body.task_id, seed.tasks[0].task_id);
    assert.equal(body.notice.title, "ECC PR bot 2026-12-07");
    assert.equal(body.notice.body, "3 merged, 1 held.");
    assert.deepEqual({ ...body.notice.file }, { name: "REPORT.md", path: `notices/${id}/REPORT.md`, bytes: Buffer.byteLength(src.text), sha256: sha(src.text), source_path: src.path });
    assert.equal(readFileSync(join(support, "tasks", key, "notices", id, "REPORT.md"), "utf8"), src.text, "the copy holds what was sent");

    const again = await kairos([...argv, "--command-id", id]);
    assert.equal(again.code, EXIT.ok, again.err);
    assert.equal(again.json().response.body.attention_id, body.attention_id);
    assert.equal(again.json().response.body.receipt.replayed, true);
    const retried = await kairos(["retry", id, "--json"]);
    assert.equal(retried.code, EXIT.ok, retried.err);

    const task = (await ksp.request("task.get", { task_id: seed.tasks[0].task_id })).body.task;
    const notices = task.attention.filter((r) => r.reason === "notify");
    assert.equal(notices.length, 1, "a replayed command never raises a second notice");
    assert.equal(notices[0].kind, "requested");
    assert.equal(notices[0].scope, "task");
    assert.equal(notices[0].notice.file.path, `notices/${id}/REPORT.md`);
    assert.match(notices[0].summary, /^ECC PR bot 2026-12-07: 3 merged, 1 held\.$/);

    const file = (await ksp.request("attention.notice_file", { attention_id: body.attention_id })).body;
    assert.equal(file.text, src.text);
    assert.equal(file.missing, false);

    // A second, different notice is its own record (one notification each).
    const second = await kairos(["notify", "--task", seed.tasks[0].task_id, "--title", "Again", "--body", ""]);
    assert.equal(second.code, EXIT.ok, second.err);
    assert.match(second.out, /^attention\.notify done$/m);
    assert.match(second.out, /^ {2}title {7}Again$/m);
    const after = (await ksp.request("task.get", { task_id: seed.tasks[0].task_id })).body.task;
    assert.equal(after.attention.filter((r) => r.reason === "notify").length, 2);
  });
});

test("in an agent's shell the notice names the agent; another task is refused", opts, async (t) => {
  await withKairosd(t, async ({ support, seed, ksp, kairos, reportEnv }) => {
    const env = reportEnv(0);
    const src = report(support, "notes.MD", "# Notes\n");
    const own = await kairos(["notify", "--task", seed.tasks[0].key, "--title", "Done", "--body", "See notes", "--file", src.path, "--json"], env);
    assert.equal(own.code, EXIT.ok, own.err);
    const body = own.json().response.body;
    assert.equal(body.scope, "agent");
    assert.equal(body.agent_id, seed.agents[0].agent_id);
    assert.equal(body.notice.file.name, "notes.MD");
    const agent = (await ksp.request("agent.get", { agent_id: seed.agents[0].agent_id })).body.agent;
    assert.ok((agent.attention ?? []).some((r) => r.attention_id === body.attention_id), "the agent's own attention lists it");
    const other = await kairos(["notify", "--task", seed.tasks[1].task_id, "--title", "Nope", "--body", "x"], env);
    assert.equal(other.code, EXIT.refused, other.out + other.err);
    assert.match(other.err, /E_ROLE_FORBIDDEN/);
    // KAI-224: another task's key, or an unknown one, names the report token's limit; without the token the message is the plain one.
    for (const key of [seed.tasks[1].key, "NOPE-1"]) {
      const foreign = await kairos(["notify", "--task", key, "--title", "Nope", "--body", "x"], env);
      assert.equal(foreign.code, EXIT.usage, foreign.out + foreign.err);
      assert.match(foreign.err, new RegExp(`cannot use task "${key}" here: an agent's report token \\(KAIROS_REPORT_TOKEN\\) reaches only the agent's own task`));
      assert.doesNotMatch(foreign.err, /no task with key/);
    }
    const plain = await kairos(["notify", "--task", "NOPE-1", "--title", "Nope", "--body", "x"]);
    assert.equal(plain.code, EXIT.usage);
    assert.match(plain.err, /no task with key "NOPE-1"$/m);
    assert.doesNotMatch(plain.err, /report token/);
    assert.equal(existsSync(join(support, "tasks", seed.tasks[1].key, "notices")), false, "a refused notice stores nothing");
  });
});

// KAI-155: an agent notifies only on its own task, so its report token supplies --task.
test("in an agent's shell --task defaults to the agent's own task", opts, async (t) => {
  await withKairosd(t, async ({ seed, kairos, reportEnv }) => {
    const env = reportEnv(1);
    const r = await kairos(["notify", "--title", "Tests pass", "--body", "Ready for review", "--json"], env);
    assert.equal(r.code, EXIT.ok, r.err);
    const body = r.json().response.body;
    assert.equal(body.task_id, seed.agents[1].task_id);
    assert.equal(body.agent_id, seed.agents[1].agent_id);
    assert.equal(body.scope, "agent");
  });
});

// KAI-155: a notice can leave the Mac by email or iMessage, so its text is scrubbed twice: the CLI
// removes its own report token, and kairosd runs M7's secret redactor over the title and body.
test("a notice's title and body never carry the agent's report token or a known secret shape", opts, async (t) => {
  await withKairosd(t, async ({ seed, ksp, kairos, reportEnv }) => {
    const token = "notify-report-token-" + "0123456789abcdef".repeat(3);
    const env = reportEnv(0, token);
    const fake = "AKIA" + "ABCDEFGHIJKLMNOP"; // matches M7's aws_access_key rule; not a real key
    const r = await kairos(["notify", "--title", `Key ${fake} rotated`, "--body", `the token was ${token}; also KAIROS_REPORT_TOKEN=${token}`, "--json"], env);
    assert.equal(r.code, EXIT.ok, r.err);
    const body = r.json().response.body;
    assert.equal(body.notice.title, "Key [REDACTED:aws_access_key] rotated");
    // The bare token is the CLI's scrub; the assignment form is also M7's kairos_token rule.
    assert.equal(body.notice.body, "the token was [REDACTED:report_token]; also [REDACTED:kairos_token]");
    const task = (await ksp.request("task.get", { task_id: seed.tasks[0].task_id })).body.task;
    const stored = task.attention.find((a) => a.attention_id === body.attention_id);
    assert.ok(!JSON.stringify(stored).includes(fake) && !JSON.stringify(stored).includes(token), "nothing secret is stored");
  });
});

test("KAI-231: --auto-clear parses durations/off and forwards auto_clear_minutes and clear_unseen", opts, async (t) => {
  assert.equal(parseAutoClear("30m"), 30);
  assert.equal(parseAutoClear("12h"), 720);
  assert.equal(parseAutoClear("3d"), 4320);
  assert.equal(parseAutoClear("off"), null);
  assert.equal(parseAutoClear("never"), null);
  assert.throws(() => parseAutoClear("bogus"), /off/);

  await withKairosd(t, async ({ seed, ksp, kairos, reportEnv }) => {
    const env = reportEnv(0);
    const r = await kairos(["notify", "--title", "Auto clear", "--body", "Check it.", "--auto-clear", "2h", "--clear-unseen", "--json"], env);
    assert.equal(r.code, EXIT.ok, r.err);
    const body = r.json().response.body;
    assert.equal(body.notice.auto_clear_minutes, 120);
    assert.equal(body.notice.clear_unseen, true);

    const agent = (await ksp.request("agent.get", { agent_id: seed.agents[0].agent_id })).body.agent;
    const stored = agent.attention.find((a) => a.attention_id === body.attention_id);
    assert.equal(stored.notice.auto_clear_minutes, 120);
    assert.equal(stored.notice.clear_unseen, true);

    const keep = await kairos(["notify", "--title", "Keep forever", "--body", "Pinned.", "--auto-clear", "off", "--json"], env);
    assert.equal(keep.code, EXIT.ok, keep.err);
    assert.equal(keep.json().response.body.notice.auto_clear_minutes, null);
  });
});
