// KAI-227: `kairos orchestrator list|show|message` against one in-process kairosd whose `claude` is a
// script: it answers at once, or holds while the prompt says HOLD and the gate file is missing. Every
// command passes `--support`, so none of them reaches the installed kairosd.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, run, USAGE } from "@kairos/cli";
import { startDaemon } from "@kairos/kairosd";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { pickProject } from "../dist/orchestrator.js";
import { client, socketPath } from "../../../services/kairosd/test/helpers.mjs";

const opts = { timeout: 90_000 };
const ALL = "00000000-0000-7000-8000-000000000000";

async function boot(t) {
  const dir = mkdtempSync(join(tmpdir(), "ko-"));
  const support = join(dir, "s");
  const gate = join(dir, "go");
  const claude = join(dir, "claude");
  writeFileSync(claude, `#!${process.execPath}
const { existsSync } = require("node:fs");
let input = "";
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", () => {
  const asked = input.slice(input.lastIndexOf("<queue-user-message>"));
  const who = asked.includes("Request from the All Orchestrator") ? "all" : "user";
  const done = () => process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "reply to " + who + " in " + process.env.KAIROS_QCHAT_CONVERSATION }));
  if (!asked.includes("HOLD")) return done();
  const timer = setInterval(() => { if (existsSync(${JSON.stringify(gate)})) { clearInterval(timer); done(); } }, 20);
});
`);
  chmodSync(claude, 0o755);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {}, testReports: { timers: false, resultsRoot: null }, testSchedules: { timers: false },
    testQChat: { timers: false, resolve: (name) => (name === "claude" ? claude : null) } });
  t.after(async () => {
    daemon.stop();
    await daemon.stopped;
    rmSync(dir, { recursive: true, force: true });
  });
  (await client.waitForReady(socketPath(support), client.readToken(support), { deadlineMs: 20_000 })).client.close();
  const cli = async (args, env = {}) => {
    let out = "";
    let err = "";
    const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } }, env: { HOME: dir, PATH: process.env.PATH, ...env } });
    return { code, out, err };
  };
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token: client.readToken(support), role: "desktop", capabilities: [] });
  const create = async (name) => (await c.request("project.create", { command_id: uuidv7(), name })).body.project_id;
  const ids = { kairos: await create("Kairos"), ecc: await create("ECC board") };
  c.close();
  return { cli, ids, release: () => writeFileSync(gate, "") };
}

const IN_ALL = { KAIROS_QCHAT_CHILD: "1", KAIROS_QCHAT_CONVERSATION: "tab:orchestrator" };

test("usage names the three commands; a project is found by id, prefix, or name, and a shared name needs an id", () => {
  for (const verb of ["list", "show <project>", "message <project>"]) assert.ok(USAGE.includes(`kairos orchestrator ${verb}`), verb);
  const rows = [{ project_id: "p1", name: "Kairos", task_prefix: "KAI" }, { project_id: "p2", name: "Twin", task_prefix: null }, { project_id: "p3", name: "twin", task_prefix: "TWO" }];
  for (const value of ["p1", "kai", "KAIROS"]) assert.equal(pickProject(rows, value).project_id, "p1");
  assert.equal(pickProject(rows, "two").project_id, "p3");
  assert.throws(() => pickProject(rows, "twin"), /2 projects are named "twin"; use a project_id: p2, p3/);
  assert.throws(() => pickProject(rows, "nope"), /no project "nope"; use one of: Kairos \[KAI\], Twin, twin \[TWO\]/);
});

test("All messages a project's Orchestrator and reads its reply; a busy one is refused, and list and show report them", opts, async (t) => {
  const { cli, ids, release } = await boot(t);
  const asked = await cli(["orchestrator", "message", "kairos", "What is blocked?", "--wait", "60"], IN_ALL);
  assert.equal(asked.code, EXIT.ok, asked.err);
  assert.match(asked.out, new RegExp(`reply to all in project:${ids.kairos}`));

  const typed = JSON.parse((await cli(["orchestrator", "message", ids.ecc, "Status?", "--wait", "60", "--json"])).out);
  assert.equal(typed.sent, true);
  assert.equal(typed.reply.text, `reply to user in project:${ids.ecc}`, "from a plain terminal the user is asking");

  const held = await cli(["orchestrator", "message", "Kairos", "HOLD this"], IN_ALL);
  assert.equal(held.code, EXIT.ok, held.err);
  assert.match(held.out, /^Sent\. The Kairos.* Orchestrator is working on it\. .*posted in this chat/);
  const busy = await cli(["orchestrator", "message", "Kairos", "And this"], IN_ALL);
  assert.equal(busy.code, EXIT.refused);
  assert.match(busy.err, /answering another message; nothing was sent/);
  const listed = JSON.parse((await cli(["orchestrator", "list", "--json"])).out).orchestrators;
  assert.deepEqual(listed.map((o) => [o.project_id, o.conversation, o.responding]).sort(), [
    [ALL, "tab:orchestrator", false], [ids.kairos, `project:${ids.kairos}`, true], [ids.ecc, `project:${ids.ecc}`, false]].sort());
  release();
  const next = await cli(["orchestrator", "message", "Kairos", "Now?", "--wait", "60"], IN_ALL);
  assert.equal(next.code, EXIT.ok, next.err);

  const shown = await cli(["orchestrator", "show", "Kairos", "--messages", "2"]);
  assert.match(shown.out, /^Kairos.* Orchestrator · idle · 6 messages\nAll Orchestrator · .*\n  Now\?\norchestrator · /);
  // The held reply ended with no All turn running, so it was carried to All's chat.
  assert.match((await cli(["orchestrator", "show", "All"])).out, /Kairos Orchestrator · .*\n  reply to all in project:/);
  assert.match((await cli(["orchestrator", "list"])).out, /ECC board.* · idle since /);
});

test("only the user and the All Orchestrator may message one", opts, async (t) => {
  const { cli, ids } = await boot(t);
  const refused = async (args, env, why) => {
    const r = await cli(args, env);
    assert.equal(r.code, EXIT.usage, r.out);
    assert.match(r.err, why);
  };
  const ask = ["orchestrator", "message", "ECC board", "hi"];
  await refused(ask, { KAIROS_REPORT_TOKEN: "t" }, /an agent cannot message an Orchestrator as the user/);
  await refused(ask, { ...IN_ALL, KAIROS_QCHAT_CONVERSATION: `project:${ids.kairos}` }, /only the All Orchestrator messages other Orchestrators/);
  await refused(ask, { KAIROS_QCHAT_CHILD: "1" }, /only the All Orchestrator messages other Orchestrators/);
  await refused(["orchestrator", "message", "All", "hi"], IN_ALL, /All Orchestrator's own chat/);
  await refused(["orchestrator", "message", "ECC board"], {}, /needs a project and the text/);
  await refused([...ask, "--wait", "601"], {}, /whole number from 0 to 600/);
  await refused(["orchestrator", "ask"], {}, /unknown orchestrator command ask/);
  await refused(["agent", "approve", "--all"], { ...IN_ALL, KAIROS_QCHAT_CONVERSATION: `project:${ids.kairos}` }, new RegExp(`use --project ${ids.kairos}`));
  assert.equal(JSON.parse((await cli(["orchestrator", "show", "ECC board", "--json"])).out).total, 0, "nothing was sent");
});
