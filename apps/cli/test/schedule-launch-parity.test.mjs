// KAI-156 lane A, criterion 1: `kairos schedule add ... --role --permissions -- <provider args>`
// against a real in-process kairosd (strict schemas, migration 0021). When the schedule fires,
// session.create receives the provider arguments, role, and permissions exactly as
// `kairos session create --provider <p> --role <r> --prompt <text> -- <args>` sends them (the
// providerCreateBody the CLI builds), with --permissions added and no --binary (kairosd finds the
// installed CLI). A command schedule fires a generic session wrapped in script(1).
import assert from "node:assert/strict";
import { test } from "node:test";
import { EXIT, providerCreateBody, run } from "@kairos/cli";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../../../services/kairosd/dist/daemon.js";
import { client, socketPath, tempSupport } from "../../../services/kairosd/test/helpers.mjs";
import { seedIdentityStore } from "../../../services/kairosd/test/identity-store.mjs";

const opts = { timeout: 120_000 };

async function withKairosd(t, body) {
  const support = tempSupport(t);
  const seed = await seedIdentityStore(support, { tasks: 1 });
  let offset = 0;
  let service = null;
  const launches = [];
  const daemon = await startDaemon({
    support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, echo: () => {},
    testReports: { timers: false, resultsRoot: null },
    testSchedules: {
      timers: false,
      now: () => Date.now() + offset,
      createSession: async (sent) => {
        launches.push(sent);
        return { agent_id: uuidv7(), session_id: uuidv7(), created: true };
      },
      recordPrompt: async () => {},
    },
    testScheduleService: (s) => { service = s; },
  });
  try {
    const token = client.readToken(support);
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        (await client.waitForReady(socketPath(support), token, { deadlineMs: 2_000 })).client.close();
        break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
    }
    // --support before "--", so it is never a provider argument.
    const kairos = async (args) => {
      let out = "";
      let err = "";
      const dash = args.indexOf("--");
      const argv = dash === -1 ? [...args, "--support", support] : [...args.slice(0, dash), "--support", support, ...args.slice(dash)];
      const code = await run(argv, { io: { out: (s) => (out += s), err: (s) => (err += s) }, env: { PATH: process.env.PATH, HOME: process.env.HOME }, sleep: () => Promise.resolve() });
      return { code, out, err, json: () => JSON.parse(out) };
    };
    const fireAll = async () => {
      offset = 10 * 60_000;
      return service.runDue();
    };
    await body({ support, task: seed.tasks[0], kairos, launches, fireAll });
  } finally {
    daemon.stop();
    await daemon.stopped;
  }
}

test("a fired launch carries the provider args, role, and permissions exactly as session create would", opts, async (t) => {
  await withKairosd(t, async ({ task, kairos, launches, fireAll }) => {
    const codexArgs = ["-c", "sandbox_workspace_write.network_access=true", "--add-dir", "/Users/me/Documents/ECC"];
    const codex = await kairos(["schedule", "add", task.task_id, "PR bot", "Review the open PRs", "--in", "1", "--provider", "codex", "--role", "orchestrator", "--permissions", "auto", "--json", "--", ...codexArgs]);
    assert.equal(codex.code, EXIT.ok, codex.err);
    const claudeArgs = ["--model", "claude-opus-5-5"];
    const claude = await kairos(["schedule", "add", task.task_id, "Lead", "Plan the release", "--in", "1", "--role", "engineering", "--permissions", "bypass", "--", ...claudeArgs]);
    assert.equal(claude.code, EXIT.ok, claude.err);
    // The stored options are shown by schedule list.
    const listed = await kairos(["schedule", "list"]);
    assert.match(listed.out, /options {5}role orchestrator · permissions auto · args -c sandbox_workspace_write\.network_access=true --add-dir \/Users\/me\/Documents\/ECC/);
    const json = (await kairos(["schedule", "list", "--json"])).json();
    assert.deepEqual(json.schedules.find((s) => s.title === "PR bot").provider_options, { argv: codexArgs, permissions: "auto", role: "orchestrator" });

    assert.equal(await fireAll(), 2);
    assert.equal(launches.length, 2);
    for (const [provider, title, prompt, argv, role, permissions] of [["codex", "PR bot", "Review the open PRs", codexArgs, "orchestrator", "auto"], ["claude", "Lead", "Plan the release", claudeArgs, "engineering", "bypass"]]) {
      const fired = launches.find((l) => l.title === title);
      // What `kairos session create --task <id> --provider <p> --role <r> --prompt <text> -- <args>` sends.
      const cli = providerCreateBody({ task: task.task_id, agent: null, provider, argv, cols: 200, rows: 50, prompt, role, ...(provider === "codex" ? { binary: "/opt/homebrew/bin/codex" } : {}) });
      const { binary: _binary, ...cliOptions } = cli.provider_options;
      assert.deepEqual(fired.provider_options, { ...cliOptions, permissions }, `${provider}: argv, start_args, and role as session create sends them, plus permissions`);
      assert.deepEqual(fired.provider_options.argv, argv);
      assert.equal(fired.provider, cli.provider);
      assert.equal(fired.task_id, cli.task_id);
      assert.equal(fired.agent_id, null);
      assert.equal("binary" in fired.provider_options, false, "kairosd finds the installed CLI");
    }
  });
});

test("a command schedule through the CLI and kairosd: a generic launch in script(1), windows on the wire", opts, async (t) => {
  await withKairosd(t, async ({ support, task, kairos, launches, fireAll }) => {
    const added = await kairos(["schedule", "add", task.task_id, "PR gate", "--command", "--cwd", "/tmp", "--in", "1", "--every", "1440", "--window-end", new Date(Date.now() + 31 * 60_000).toISOString(), "--json", "--", "/bin/echo", "gate ok"]);
    assert.equal(added.code, EXIT.ok, added.err);
    const schedule = added.json().response.body.schedule;
    assert.equal(schedule.provider, "generic");
    assert.equal(schedule.prompt, "cd /tmp && /bin/echo 'gate ok'");
    assert.equal(schedule.on_late, "skip");
    assert.equal(Date.parse(schedule.window_end) - Date.parse(schedule.fire_at) > 29 * 60_000, true);
    assert.equal(await fireAll(), 1);
    const [fired] = launches;
    assert.equal(fired.provider, "generic");
    assert.deepEqual(fired.provider_options.argv.slice(0, 3), ["/usr/bin/script", "-q", "-F"]);
    assert.equal(fired.provider_options.argv[3], `${support}/schedules/logs/${fired.command_id}.log`, "kairosd's own log folder");
    assert.deepEqual(fired.provider_options.argv.slice(-4), ["kairos-schedule", "/tmp", "/bin/echo", "gate ok"]);
    const runs = (await kairos(["schedule", "list", "--json"])).json().runs;
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, true);
    assert.equal(typeof runs[0].session_id, "string");
    // This fake launch made no session row, so kairosd records the exit as unknown at once.
    assert.equal(runs[0].outcome, "failed");
    assert.equal(runs[0].detail, "The command's session is gone; its exit status is unknown.");
    assert.equal(typeof runs[0].ended_at, "string");
  });
});
