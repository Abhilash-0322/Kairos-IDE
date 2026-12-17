// `kairos task status` and `kairos cleanup` argument handling (KAI-088 lane B). Usage errors exit
// 2 before any connection, journal entry, or request. The end-to-end path against a real
// kairosd is scripts/qa/cleanup-e2e.mjs.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { EXIT, USAGE, run } from "@kairos/cli";
import { scratch } from "../../../packages/git/test/helpers.mjs";

async function command(args, support) {
  let out = "", err = "";
  const code = await run([...args, "--support", support], { io: { out: (s) => { out += s; }, err: (s) => { err += s; } } });
  return { code, out, err };
}

test("task status and cleanup usage errors exit 2 and write no journal", async (t) => {
  const s = scratch("kairos-cli-cleanup-");
  t.after(s.cleanup);
  const cases = [
    [["task", "status", "QA-1"], /task status needs <task_id\|key> and a status/],
    [["task", "status", "QA-1", "done"], /status must be one of backlog, in-progress, qa, resolved, cancelled/],
    [["cleanup", "preview"], /cleanup preview needs --task or --repository/],
    [["cleanup", "execute"], /cleanup execute needs --task, or --plan and --hash/],
    [["cleanup", "execute", "--plan", "p"], /cleanup execute needs --task, or --plan and --hash/],
    [["cleanup", "nope"], /unknown cleanup command nope/],
    [["cleanup", "preview", "extra", "--task", "x"], /takes flags only/],
  ];
  for (const [args, message] of cases) {
    const r = await command(args, s.dir);
    assert.equal(r.code, EXIT.usage, `${args.join(" ")}: ${r.err}`);
    assert.match(r.err, message);
  }
  assert.equal(existsSync(join(s.dir, "cli", "commands")), false, "nothing was journaled");
});

test("usage lists the new commands", () => {
  for (const line of ["kairos task status <task_id|key>", "kairos cleanup preview", "kairos cleanup execute", "kairos cleanup purge"]) assert.ok(USAGE.includes(line), line);
});
