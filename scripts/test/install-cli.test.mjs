import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { activateUnits, waitUnloaded, assertManagedLink, assertNoLiveHost, parseArgs, probeHostEndpoint, readinessArgs, rustArtifact, verifySource, writeAtomic } from "../install-cli.mjs";

const COMMIT = "a".repeat(40);
function temp(t) {
  const root = mkdtempSync(join(tmpdir(), "kairos-cli-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("installer refuses incomplete arguments and requires an exact reviewed commit", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  for (const args of [[], ["--commit", "HEAD"], ["--commit"], ["--force"], ["--bin-dir", "--commit", COMMIT]]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(["--commit", COMMIT]).commit, COMMIT);
});

test("source gate refuses dirty, unpublished, non-main and feature-worktree installations", (t) => {
  const root = temp(t);
  mkdirSync(join(root, ".git"));
  const replies = new Map([
    ["rev-parse --path-format=absolute --git-common-dir", join(root, ".git")],
    ["symbolic-ref --short HEAD", "main"], ["status --porcelain", ""],
    ["rev-parse HEAD", COMMIT], ["ls-remote --exit-code origin refs/heads/main", `${COMMIT}\trefs/heads/main`],
    ["rev-parse refs/remotes/origin/main", COMMIT],
  ]);
  const execute = (command, args) => { assert.equal(command, "git"); const value = replies.get(args.slice(2).join(" ")); assert.notEqual(value, undefined); return value; };
  assert.equal(verifySource(root, COMMIT, execute).remoteMain, COMMIT);
  for (const [key, bad] of [["status --porcelain", " M changed.ts"], ["symbolic-ref --short HEAD", "feature"], ["rev-parse HEAD", "b".repeat(40)], ["ls-remote --exit-code origin refs/heads/main", "b".repeat(40)], ["rev-parse refs/remotes/origin/main", "b".repeat(40)]]) {
    const old = replies.get(key); replies.set(key, bad);
    assert.throws(() => verifySource(root, COMMIT, execute)); replies.set(key, old);
  }
  const feature = join(root, "feature"); mkdirSync(feature);
  assert.throws(() => verifySource(feature, COMMIT, execute), /canonical checkout/);
});

test("activation never overwrites an unrelated executable or dangling foreign link", (t) => {
  const root = temp(t), command = join(root, "kairos"), support = join(root, "support");
  assert.doesNotThrow(() => assertManagedLink(command, support));
  writeFileSync(command, "user content");
  assert.throws(() => assertManagedLink(command, support), /unmanaged/);
  rmSync(command); symlinkSync("/missing/user-command", command);
  assert.throws(() => assertManagedLink(command, support), /another installation/);
  rmSync(command); symlinkSync(join(support, "runtime", "old", "bin", "kairos"), command);
  assert.doesNotThrow(() => assertManagedLink(command, support));
});

test("readiness pins both endpoint overrides and Cargo provenance uses the reported native artifact", () => {
  const args = readinessArgs("/intended/support");
  assert.equal(args[args.indexOf("--support") + 1], "/intended/support");
  assert.equal(args[args.indexOf("--socket") + 1], "/intended/support/run/ksp.sock");
  const artifact = { reason: "compiler-artifact", target: { name: "kairos-pty", kind: ["bin"] }, executable: "/build/aarch64-apple-darwin/release/kairos-pty" };
  const output = `${JSON.stringify({ reason: "build-finished", success: true })}\n${JSON.stringify(artifact)}\n`;
  assert.equal(rustArtifact(output, "/build"), artifact.executable);
  assert.throws(() => rustArtifact(output, "/other"), /outside/);
  assert.throws(() => rustArtifact("", "/build"), /exactly one/);
  assert.throws(() => rustArtifact(`${output}${JSON.stringify(artifact)}`, "/build"), /exactly one/);
});

test("activation restores previous services on each failure before new coordinator startup", async () => {
  for (const failure of ["stop-coordinator", "host-check", "stop-host", "write-host", "start-host", "write-coordinator"]) {
    const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true };
    let failed = false;
    const step = (name) => { if (!failed && name === failure) { failed = true; throw new Error(name); } };
    await assert.rejects(activateUnits({
      previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
      stop: (unit) => { step(`stop-${unit}`); loaded[unit] = false; },
      start: (unit) => { step(`start-${unit}`); loaded[unit] = true; },
      write: (unit, content = `new-${unit}`) => { step(`write-${unit}`); files[unit] = content; },
      remove: (unit) => { delete files[unit]; }, noLiveHost: () => step("host-check"),
    }), new RegExp(failure));
    assert.deepEqual(files, { host: "old-host", coordinator: "old-coordinator" }, failure);
    assert.deepEqual(loaded, { host: true, coordinator: true }, failure);
  }
});

test("stable programs move only while both units are stopped and come back on recovery (KAI-113)", async () => {
  for (const failure of [null, "stop-coordinator", "host-check", "stop-host", "exec", "write-host", "start-host", "write-coordinator"]) {
    const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true }, events = [];
    let failed = false, program = "old-program";
    const step = (name) => { events.push(name); if (!failed && name === failure) { failed = true; throw new Error(name); } };
    const run = activateUnits({
      previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
      stop: (unit) => { step(`stop-${unit}`); loaded[unit] = false; },
      start: (unit) => { step(`start-${unit}`); loaded[unit] = true; },
      write: (unit, content = `new-${unit}`) => { step(`write-${unit}`); files[unit] = content; },
      remove: (unit) => { delete files[unit]; }, noLiveHost: () => step("host-check"),
      exec: () => {
        assert.deepEqual(loaded, { host: false, coordinator: false }, "both units are stopped before a program moves");
        step("exec");
        program = "new-program";
        return { restore: () => { events.push("restore"); program = "old-program"; } };
      },
    });
    if (failure === null) {
      await run;
      assert.equal(program, "new-program");
      assert.deepEqual(events.slice(events.indexOf("stop-host")), ["stop-host", "exec", "write-host", "start-host", "write-coordinator", "start-coordinator"]);
      continue;
    }
    await assert.rejects(run, new RegExp(failure));
    assert.equal(program, "old-program", failure);
    assert.equal(events.includes("restore"), events.includes("exec") && failure !== "exec", `${failure}: restore runs exactly when a program moved`);
    assert.deepEqual(files, { host: "old-host", coordinator: "old-coordinator" }, failure);
    assert.deepEqual(loaded, { host: true, coordinator: true }, failure);
  }
});

test("a coordinator bootstrap failure never restarts an old binary after possible migration", async () => {
  const files = { host: "old-host", coordinator: "old-coordinator" }, loaded = { host: true, coordinator: true }, starts = [];
  await assert.rejects(activateUnits({
    previous: { ...files }, wasLoaded: { ...loaded }, state: (unit) => ({ loaded: loaded[unit] }),
    stop: (unit) => { loaded[unit] = false; },
    start: (unit) => { starts.push(files[unit]); if (unit === "coordinator") throw new Error("bootstrap failed"); loaded[unit] = true; },
    write: (unit, content = `new-${unit}`) => { files[unit] = content; },
    remove: (unit) => { delete files[unit]; }, noLiveHost: () => {},
  }), /bootstrap failed/);
  assert.deepEqual(starts, ["new-host", "new-coordinator"]);
  assert.equal(files.coordinator, "new-coordinator");
});

test("failed atomic replacement preserves the old file and allows restoration immediately", (t) => {
  const root = temp(t), file = join(root, "unit.plist");
  writeFileSync(file, "old plist");
  assert.throws(() => writeAtomic(file, "new plist", 0o600, () => { throw new Error("rename failed"); }), /rename failed/);
  assert.equal(readFileSync(file, "utf8"), "old plist");
  assert.deepEqual(readdirSync(root), ["unit.plist"]);
  writeAtomic(file, "restored plist");
  assert.equal(readFileSync(file, "utf8"), "restored plist");
  assert.deepEqual(readdirSync(root), ["unit.plist"]);
});

test("a live direct host without a launchd PID refuses installation without sending protocol data", async (t) => {
  const support = temp(t), endpoint = join(support, "run/pty.sock");
  mkdirSync(dirname(endpoint));
  let received = 0;
  const peers = new Set();
  const server = createServer((socket) => {
    peers.add(socket);
    socket.on("data", (bytes) => { received += bytes.length; });
    socket.on("close", () => peers.delete(socket));
  });
  t.after(async () => {
    for (const socket of peers) socket.destroy();
    if (server.listening) await new Promise((resolveClose) => server.close(resolveClose));
  });
  assert.equal(await probeHostEndpoint(endpoint), false);
  await new Promise((resolveListen, reject) => { server.once("error", reject); server.listen(endpoint, resolveListen); });
  await assert.rejects(assertNoLiveHost(support, { pid: 0, loaded: false }), /direct or development PTY host/);
  assert.equal(received, 0);
  assert.equal(server.listening, true, "installer leaves the host running");
  for (const socket of peers) socket.destroy();
  await new Promise((resolveClose) => server.close(resolveClose));
  await assert.doesNotReject(assertNoLiveHost(support, { pid: 0, loaded: false }));
});

test("a stop waits until launchd has dropped the job, and gives up loudly (KAI-113)", async () => {
  let polls = 0;
  await waitUnloaded(() => ({ loaded: ++polls < 4 }), 1000, async () => {});
  assert.equal(polls, 4);
  await assert.rejects(waitUnloaded(() => ({ loaded: true }), 0, async () => {}), /still holds the job/);
});
