// KAI-117: `kairos report ...` over the real authenticated protocol against a real kairosd:
// generate --wait prints the Markdown, list shows it unread, read marks it, show prints it,
// schedule set/list/delete, retry replays a receipt, and usage errors never send a request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, run } from "@kairos/cli";
import { startReady, tempSupport } from "../../../services/kairosd/test/helpers.mjs";

async function command(support, args) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err, json: () => JSON.parse(out) };
}

test("kairos report generates, lists, shows, marks read, and schedules reports", { timeout: 90_000 }, async (t) => {
  const support = tempSupport(t);
  await startReady(t, support);
  const ok = async (args) => {
    const result = await command(support, args);
    assert.equal(result.code, EXIT.ok, `${args.join(" ")}: ${result.err}`);
    return result;
  };
  const project = (await ok(["project", "create", "--name", "CLI reports", "--json"])).json().response.body.project_id;
  await ok(["task", "create", "--project", project, "--title", "Report me", "--key", "CLR-1"]);

  const waited = await ok(["report", "generate", "user", "--project", project, "--wait"]);
  assert.match(waited.out, /^# Activity report \(R3\)$/m);
  assert.match(waited.out, /CLR-1: Report me/);

  const listed = await ok(["report", "list", "--unread", "--json"]);
  const runs = listed.json().reports;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].phase, "completed");
  const id = runs[0].id;
  assert.match((await ok(["report", "list"])).out, new RegExp(`^\\* ${id}  user`, "m"));

  const shown = await ok(["report", "show", id]);
  assert.equal(shown.out, waited.out);

  const read = await ok(["report", "read", id, "--json"]);
  assert.equal(read.json().response.body.report.unread, false);
  const replay = await command(support, ["retry", read.json().command_id]);
  assert.equal(replay.code, EXIT.ok, replay.err);
  assert.match(replay.out, /replayed    yes/);
  assert.equal((await ok(["report", "list", "--unread", "--json"])).json().reports.length, 0);

  const generated = await ok(["report", "generate", "latency"]);
  assert.match(generated.out, /^report\.generate done$/m);
  assert.match(generated.out, /^ {2}kind {8}latency$/m);

  const set = await ok(["report", "schedule", "set", "user", "--weekly", "1", "09:30", "--project", project, "--json"]);
  const schedule = set.json().response.body.schedule;
  assert.equal(schedule.cadence, "weekly");
  assert.equal(schedule.at_minute, 570);
  assert.equal(schedule.weekday, 1);
  assert.match((await ok(["report", "schedule", "list"])).out, new RegExp(`^${schedule.id}  user {8}weekly/1 09:30  on `, "m"));
  await ok(["report", "schedule", "delete", schedule.id]);
  assert.equal((await ok(["report", "schedule", "list"])).out, "no schedules\n");

  for (const bad of [["report", "generate", "nope"], ["report", "generate", "user", "--task", "a", "--project", "b"], ["report", "schedule", "set", "user"], ["report", "schedule", "set", "user", "--daily", "25:00"], ["report", "show"], ["report", "frobnicate"]]) {
    const r = await command(support, bad);
    assert.equal(r.code, EXIT.usage, `${bad.join(" ")}: ${r.out}${r.err}`);
  }
});
