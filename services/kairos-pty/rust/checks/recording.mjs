// KAI-159 recording and OS-stop check, real Rust host (release build).
// 1. Generation 1 of a session prints a line and exits. Its output is on disk.
// 2. Generation 2 of the same session_id: its stream starts with generation 1's output,
//    then the divider, then its own output; the divider is recorded once.
// 3. OS stop: a running session that traps SIGINT gets Ctrl-C first, prints that it
//    did, and exits on its own before the drain; the host records end reason os_stop.
// Usage: node services/kairos-pty/rust/checks/recording.mjs (after cargo build --release -p kairos-pty)
const REPO = process.cwd();
const H = await import(`${REPO}/conformance/pty/lib/harness.mjs`);
const { mkdtempSync, readFileSync, readdirSync, rmSync } = await import("node:fs");
const { join } = await import("node:path");
const { tmpdir } = await import("node:os");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const records = mkdtempSync(join(tmpdir(), "kpty-rec-"));
const failures = [];
const check = (ok, what, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push({ what, detail });
};
const recorded = (id) => {
  const dir = join(records, id);
  return Buffer.concat(readdirSync(dir).filter((n) => n.endsWith(".seg")).sort().map((n) => readFileSync(join(dir, n)))).toString("utf8");
};
const generations = (id) => readFileSync(join(records, id, "generations.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

const host = await H.startHost({ model: "none", name: "rust", args: ["--record-dir", records] });
try {
  const c = await host.connect();
  const id = H.uuid();
  const spawned = [];
  const run = async (epoch, argv) => {
    const key = { session_id: id, runtime_epoch: epoch };
    spawned[epoch] = await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv, cwd: REPO, env: H.baseEnv(REPO), lease_gen: 1, model: null });
    await c.subscribe(key, { mode: "lossless", from: "oldest", priority: "normal", autoAck: true });
    await c.waitExit(key, 10_000);
    return c.stream(key).text;
  };
  await run(1, ["/bin/sh", "-c", "echo first-generation-output"]);
  await sleep(200);
  check(recorded(id).includes("first-generation-output"), "generation 1's output is recorded", recorded(id));
  const second = await run(2, ["/bin/sh", "-c", "echo second-generation-output"]);
  const a = second.indexOf("first-generation-output");
  const d = second.indexOf("── ");
  const b = second.indexOf("second-generation-output");
  check(a >= 0 && d > a && b > d, "generation 2's stream: history, divider, live output", JSON.stringify(second));
  const through = spawned[2]?.history_through_seq;
  const live = c.stream({ session_id: id, runtime_epoch: 2 }).events.filter((e) => e.kind === "output" && e.seq > through).map((e) => e.payload.toString("utf8")).join("");
  check(spawned[1]?.history_through_seq === undefined && Number.isInteger(through) && live.includes("second-generation-output") && !live.includes("first-generation-output"),
    `pty.spawn reports history_through_seq ${through}, and output after it is generation 2's own`, { first: spawned[1], second: spawned[2], live });
  check(/(Session ended|Terminal host stopped|Mac restarted) .*resumed/.test(second), "the divider names the previous end", second.slice(d, d + 80));
  await sleep(200);
  const all = recorded(id);
  check(all.split("── ").length === 2 && all.endsWith("second-generation-output\r\n"), "the recording holds each output once and the divider once", JSON.stringify(all));
  check(generations(id).map((g) => `${g.event}:${g.epoch}`).join(",") === "start:1,end:1,start:2,end:2", "generations.jsonl has each start and end", generations(id));

  // OS stop: interrupt first.
  const stopId = H.uuid();
  const key = { session_id: stopId, runtime_epoch: 1 };
  const script = "trap 'echo got-interrupt; exit 0' INT; echo ready; while :; do sleep 0.1; done";
  // A second session takes SIGINT's default action: the host's interrupt kills it.
  const dieKey = { session_id: H.uuid(), runtime_epoch: 1 };
  await c.request("pty.spawn", { ...dieKey, cols: 80, rows: 24, argv: ["/bin/sh", "-c", "echo ready; exec /bin/sleep 60"], cwd: REPO, env: H.baseEnv(REPO), lease_gen: 1, model: null });
  await c.subscribe(dieKey, { mode: "lossless", from: "oldest", priority: "normal", autoAck: true });
  await c.request("pty.spawn", { ...key, cols: 80, rows: 24, argv: ["/bin/sh", "-c", script], cwd: REPO, env: H.baseEnv(REPO), lease_gen: 1, model: null });
  await c.subscribe(key, { mode: "lossless", from: "oldest", priority: "normal", autoAck: true });
  for (let i = 0; i < 50 && !c.stream(key).text.includes("ready"); i += 1) await sleep(50);
  const started = Date.now();
  process.kill(host.pid, "SIGTERM");
  const exit = await c.waitExit(key, 5_000);
  const elapsed = Date.now() - started;
  const died = await c.waitExit(dieKey, 5_000);
  check(died.exit?.reason === "host_drain" && died.exit?.signal === "SIGINT", "a program the interrupt killed ends host_drain, not killed", died.exit);
  check(c.stream(key).text.includes("got-interrupt"), "OS stop sent Ctrl-C and the program saw it", c.stream(key).text);
  check(exit.exit?.reason === "exited" && exit.exit?.exit_code === 0, "the program exited on its own before the drain", exit.exit);
  check(elapsed < 1_500, `it ended in ${elapsed} ms, without waiting out the interrupt pause`, elapsed);
  // The host drains and exits; poll, since the harness unrefs its child.
  const alive = () => { try { process.kill(host.pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i += 1) await sleep(50);
  check(!alive() && host.log().includes('"stopped"'), "the host drained and stopped", host.log().split("\n").slice(-5));
  check(recorded(stopId).includes("got-interrupt"), "the interrupt's output is recorded", recorded(stopId));
  const stopGens = generations(stopId);
  check(stopGens.at(-1)?.reason === "os_stop", "its generation ends with reason os_stop", stopGens);
  const log = host.log();
  check(/"os_stop_interrupt".*"sessions":2/.test(log), "the host logged os_stop_interrupt", log.split("\n").filter((l) => l.includes("os_stop")));
} finally {
  await host.stop();
  rmSync(records, { recursive: true, force: true });
}
if (failures.length > 0) {
  console.log(JSON.stringify(failures, null, 1));
  process.exit(1);
}
console.log("recording check passed");
