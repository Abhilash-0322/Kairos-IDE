// M8-C13: the generic adapter is coarse and honest, with a real PTY. Three CLIs (bash, vim, a
// scripted fake CLI) launch through kairosd and the real kairos-pty host; heuristic observations
// sampled from the attached view's output position change 0 states; `relaunch` is labeled in 100% of views.
// Runs only when KAIROS_PTY_BIN names a host binary, and then only through `pnpm run heavy`.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { applyProcessTrigger, recordObservation, startTracker, statusAt, statusViewProblems } from "@kairos/domain";
import { RELAUNCH_LABEL, genericAdapter, heuristicObservation, providerView, resolveLaunch, statusPolicyFor, storedArgv } from "@kairos/providers";

const HOST_BIN = process.env.KAIROS_PTY_BIN;
const skip = HOST_BIN ? false : "needs a PTY host binary in KAIROS_PTY_BIN (run through pnpm run heavy)";
const FAKE_CLI = fileURLToPath(new URL("./fixtures/fake-cli.mjs", import.meta.url));

const CLIS = [
  { name: "bash", argv: ["/bin/bash", "--noprofile", "--norc", "-i"], type: "echo kairos-c13\r", quit: "exit\r" },
  { name: "vim", argv: ["/usr/bin/vim", "-u", "NONE", "-N", "-n"], type: "ihello kairos\x1b", quit: ":q!\r" },
  { name: "fake-cli", argv: [process.execPath, FAKE_CLI], type: "ping\r", quit: "quit\r" },
];

test("M8-C13: bash, vim, and a scripted fake CLI launch on a real PTY; 0 state changes from heuristic observations; relaunch labeled in 100% of views", { skip, timeout: 120_000 }, async (t) => {
  const pty = await import("./real-pty.mjs");
  const home = mkdtempSync(join(tmpdir(), "kai036-c13-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { support, seed, proc, host, hostPid } = await pty.startDaemon(t, HOST_BIN);
  const c = await pty.connect(support, proc.token);
  const probe = await genericAdapter.probe({ os: "macos", binary: "", run: async () => assert.fail("the generic adapter never probes a binary") });
  const entry = probe.entry;
  assert.equal(entry.adapter, "generic-pty");
  const policy = statusPolicyFor(entry);
  const base = { PATH: "/usr/bin:/bin", HOME: home, TERM: "xterm-256color", LANG: "en_US.UTF-8", KAIROS_SESSION_ID: "a-parent-session" };
  const secrets = { reportToken: "fixture-report-token", hookToken: "fixture-hook-token", secret: () => assert.fail("no secret refs") };

  let views = 0;
  let labeled = 0;
  let heuristicChanges = 0;
  let heuristicObservations = 0;
  const results = [];
  for (const [i, cli] of CLIS.entries()) {
    const agent = seed.agents[i];
    const spec = genericAdapter.launchSpec({ session_id: "pending", runtime_epoch: 1, cwd: home, argv: cli.argv }, entry);
    assert.deepEqual(storedArgv(spec), cli.argv);
    assert.deepEqual(spec.expects, { identity: [], status: ["process", "heuristic"] });
    const resolved = resolveLaunch(spec, entry, base, secrets);
    assert.notEqual(resolved.env.KAIROS_SESSION_ID, "a-parent-session", "never the parent's identity");
    const created = Date.now();
    const key = await pty.createSession(c, `c13-${cli.name}`, resolved, agent);
    host.pid ??= hostPid();
    let tracker = startTracker(key.session_id, key.runtime_epoch, created);
    tracker = applyProcessTrigger(tracker, { kind: "spawn_sent" }, created, { channel: "pty:spawn" }).tracker;
    await pty.waitFor(`${cli.name} running`, async () => (await pty.listed(c, key))?.state === "running", 10_000);
    tracker = applyProcessTrigger(tracker, { kind: "host_running" }, Date.now(), { channel: "host:attached" }).tracker;
    assert.equal(tracker.snapshot.state, "running");
    await pty.attach(c, key, `c13-${cli.name}`);

    const activity = [];
    let previous = null;
    for (let sample = 0; sample < 5; sample += 1) {
      if (sample === 2) await pty.typeInto(c, key, cli.type, `c13-${cli.name}`);
      await pty.sleep(400);
      const now = Date.now();
      const head = c.headSeq(key) ?? 0;
      const obs = heuristicObservation(key, previous, head, now, policy);
      previous = head;
      const before = tracker.snapshot.state;
      const step = recordObservation(tracker, obs, now, policy, genericAdapter.stateMap);
      heuristicObservations += 1;
      assert.equal(step.record.effect, "ignored");
      assert.equal(step.record.row, 17, "section 6.2 row 17: a heuristic annotates activity only");
      const status = statusAt(step.tracker, now, policy);
      tracker = status.tracker;
      if (tracker.snapshot.state !== before) heuristicChanges += 1;
      assert.deepEqual(statusViewProblems(status.view), []);
      assert.deepEqual([status.view.state, status.view.source], ["running", "process"]);
      activity.push(status.view.activity);
      const header = providerView(probe);
      views += 1;
      if (header.resume.by === "relaunch" && header.resume.label === RELAUNCH_LABEL) labeled += 1;
    }
    assert.ok(activity.includes("output_recent"), `${cli.name}: the heuristic saw real output (${activity.join(",")})`);

    // Section 6.3: relaunch is the same argv as a new runtime, labeled.
    const relaunch = genericAdapter.resumeSpec({ session_id: key.session_id, runtime_epoch: key.runtime_epoch + 1, cwd: home, argv: cli.argv, provider_session_id: null }, entry);
    assert.deepEqual(storedArgv(relaunch), cli.argv);
    assert.deepEqual(relaunch.notices, [RELAUNCH_LABEL]);

    // Terminate: session.terminate, then the exit, ends in cancelled (rows 10).
    tracker = applyProcessTrigger(tracker, { kind: "terminate_requested" }, Date.now(), { channel: "ksp:session.terminate" }).tracker;
    const term = await pty.terminate(c, key, `c13-term-${cli.name}`);
    assert.equal(term.ok, true, JSON.stringify(term.error));
    const exited = await pty.waitFor(`${cli.name} exit`, async () => {
      const row = await pty.listed(c, key);
      return row?.exit ? row : null;
    }, 10_000);
    tracker = applyProcessTrigger(tracker, { kind: "exit", reason: exited.exit.reason }, Date.now(), { channel: "pty:exit", exit_code: exited.exit.exit_code }).tracker;
    const final = statusAt(tracker, Date.now(), policy).view;
    assert.deepEqual(statusViewProblems(final), []);
    results.push(`${cli.name}: ${activity.join(",")} -> ${final.state} (${exited.exit.reason})`);
    assert.equal(final.state, "cancelled", cli.name);
  }
  assert.equal(heuristicChanges, 0);
  assert.equal(labeled, views);
  assert.deepEqual(c.violations, [], "every kairosd message kept its schema");
  console.log(`# M8-C13 ${results.join("; ")}`);
  console.log(`# M8-C13 heuristic observations ${heuristicObservations}, state changes ${heuristicChanges}; relaunch labeled ${labeled}/${views} views`);
  c.close();
});
