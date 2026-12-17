// G4's footprint rule (conformance/pty/lib/proc.mjs hostFootprint), checked on a fake process tree, no host.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { hostFootprint, hostRows } from "../pty/lib/proc.mjs";

const HOST = 1000;
const row = (pid, ppid, stat, tty, rssKiB, command) => ({ pid, ppid, stat, tty, rssKiB, command });

test("footprint counts the host plus its session keepers, and nothing else", () => {
  const rows = [
    row(HOST, 1, "S", "??", 90_000, "kairos-pty"),
    // Keepers: direct children leading a session on a terminal, without the run mark.
    row(1001, HOST, "Ss", "ttys001", 1_500, "kairos-pty --kairos-session-keeper"),
    row(1002, HOST, "Ss+", "ttys002", 1_600, "kairos-pty --kairos-session-keeper"),
    // Commands under test: excluded by the run mark, whether a keeper's child or the host's own (Node).
    row(1003, 1001, "R+", "ttys001", 50_000, "node child.mjs flood --kairos-mark=kc1-a"),
    row(1004, HOST, "Ss+", "ttys003", 40_000, "node child.mjs flood --kairos-mark=kc1-b"),
    // kairos-term or the fake model: a child with no terminal (GATES G4 excludes it).
    row(1005, HOST, "S", "??", 300_000, "node fake-model/main.mjs"),
    // A zombie keeper holds no memory worth counting and is not live.
    row(1006, HOST, "Zs", "ttys004", 0, "(kairos-pty)"),
    // A session leader on a terminal that is not the host's child: not counted.
    row(1007, 1, "Ss", "ttys005", 9_999, "kairos-pty --kairos-session-keeper"),
  ];
  const fp = hostFootprint(rows, HOST);
  assert.equal(fp.hostKiB, 90_000);
  assert.equal(fp.keeperCount, 2);
  assert.equal(fp.keeperKiB, 3_100);
  assert.equal(fp.totalKiB, 93_100);
  assert.deepEqual(fp.members.map((m) => [m.pid, m.role]), [[HOST, "host"], [1001, "keeper"], [1002, "keeper"]]);
});

test("footprint without keepers is the host alone (the Node host)", () => {
  const rows = [row(HOST, 1, "S", "??", 450_000, "node dist/main.js"), row(1004, HOST, "Ss+", "ttys003", 40_000, "node child.mjs flood --kairos-mark=kc1-b")];
  const fp = hostFootprint(rows, HOST);
  assert.equal(fp.keeperCount, 0);
  assert.equal(fp.totalKiB, 450_000);
});

test("footprint is null when the host is gone, so the sampler skips the sample", () => {
  assert.equal(hostFootprint([row(1001, HOST, "Ss", "ttys001", 1_500, "keeper")], HOST).totalKiB, null);
});

test("hostRows reads a real process and its children with RSS", { skip: process.platform === "win32" ? "Phase P: P.2" : false }, async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const rows = await hostRows(process.pid);
    const self = rows.find((r) => r.pid === process.pid);
    const kid = rows.find((r) => r.pid === child.pid);
    assert.ok(self && self.rssKiB > 0, "the host row has an RSS");
    assert.ok(kid && kid.ppid === process.pid, "a direct child is listed with its parent");
    // A child without a terminal is never a keeper.
    assert.equal(hostFootprint(rows, process.pid).keeperCount, 0);
  } finally {
    child.kill("SIGKILL");
  }
});
