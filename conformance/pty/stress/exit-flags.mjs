// ID: STR-C22
// G14, M2-C22, KAI-006 SC6: n = 100 each, a descendant writing 500 ms after exit, a child
// exiting while reads are paused, and the same with a writer that dies on SIGHUP (amendment 2A).
// output_complete is never true when bytes that entered the PTY are missing. Bytes delivered
// are recorded for the selection memo.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { shortDir, spawnChild, startHost } from "../lib/harness.mjs";
import { killMarked, marked } from "../lib/proc.mjs";
import { verdict, writeResult } from "./common.mjs";

export async function run({ args }) {
  const n = args.includes("--n") ? Number(args[args.indexOf("--n") + 1]) : 100;
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const dir = shortDir("kxf");
  const late = [];
  const paused = [];
  const hup = [];
  const failures = [];
  try {
    for (let i = 0; i < n; i += 1) {
      const result = join(dir, `late-${i}.json`);
      const kid = await spawnChild(c, "late", [4_096, result]);
      const { exit } = await c.waitExit(kid.key, 10_000);
      await c.until(() => existsSync(result), 5_000, "late writer reports");
      const wrote = JSON.parse(readFileSync(result, "utf8"));
      const delivered = kid.stream.text.includes(":LATEEND") ? wrote.total : 0;
      late.push({ wrote: wrote.written, delivered, outputComplete: exit.output_complete, error: wrote.error });
      if (exit.output_complete === true && delivered < wrote.written) {
        failures.push(`late ${i}: output_complete true, wrote ${wrote.written}, delivered ${delivered}`);
      }
      await killMarked(kid.mark);
      c.streams.delete(`${kid.key.session_id}/1`);
      await c.request("session.release", kid.key);
    }
    for (let i = 0; i < n; i += 1) {
      const result = join(dir, `paused-${i}.json`);
      const kid = await spawnChild(c, "paused-exit", [3_145_728, 300, result], { mode: "lossless", autoAck: false });
      await c.waitEvent("flow.state", (b) => b.session_id === kid.key.session_id && b.reads_paused, 10_000, "paused");
      for (let k = 0; k < 200 && (await marked(kid.mark)).some((row) => row.pid === kid.response.pid); k += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      kid.stream.autoAck = true;
      c.ack(kid.key, kid.stream.lastSeq);
      const { exit } = await c.waitExit(kid.key, 15_000);
      await c.until(() => existsSync(result) && JSON.parse(readFileSync(result, "utf8")).done === true, 10_000, "writer reports");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const wrote = JSON.parse(readFileSync(result, "utf8"));
      paused.push({ wrote: wrote.written, delivered: kid.stream.bytes, outputComplete: exit.output_complete, error: wrote.error });
      if (exit.output_complete === true && kid.stream.bytes < wrote.written) {
        failures.push(`paused ${i}: output_complete true, wrote ${wrote.written}, delivered ${kid.stream.bytes}`);
      }
      await killMarked(kid.mark);
      c.streams.delete(`${kid.key.session_id}/1`);
      await c.request("session.release", kid.key);
    }
    // Amendment 2A: the writer keeps SIGHUP's default action. It cannot report at the end, so
    // its count is a lower bound from completed writes (child.mjs dying-stream).
    for (let i = 0; i < n; i += 1) {
      const result = join(dir, `hup-${i}.json`);
      const kid = await spawnChild(c, "paused-exit", [3_145_728, 300, result, "dying-stream", 1_500_000], { mode: "lossless", autoAck: false });
      await c.waitEvent("flow.state", (b) => b.session_id === kid.key.session_id && b.reads_paused, 10_000, "paused");
      for (let k = 0; k < 200 && (await marked(kid.mark)).some((row) => row.pid === kid.response.pid); k += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      kid.stream.autoAck = true;
      c.ack(kid.key, kid.stream.lastSeq);
      const { exit } = await c.waitExit(kid.key, 15_000);
      let alive = true;
      for (let k = 0; k < 100 && alive; k += 1) {
        alive = (await marked(kid.mark)).length > 0;
        if (alive) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      const wrote = JSON.parse(readFileSync(result, "utf8"));
      hup.push({ wrote: wrote.written, delivered: kid.stream.bytes, outputComplete: exit.output_complete, error: wrote.error, killed: !wrote.done, treeClean: exit.tree_clean });
      if (exit.output_complete === true && kid.stream.bytes < wrote.written) {
        failures.push(`hup ${i}: output_complete true, wrote ${wrote.written}, delivered ${kid.stream.bytes}`);
      }
      await killMarked(kid.mark);
      c.streams.delete(`${kid.key.session_id}/1`);
      await c.request("session.release", kid.key);
    }
  } finally {
    await c.close();
    await host.stop();
  }
  failures.push(...c.auditErrors);
  const pass = failures.length === 0;
  const tally = (rows) => JSON.stringify({ true: rows.filter((r) => r.outputComplete === true).length, false: rows.filter((r) => r.outputComplete === false).length, null: rows.filter((r) => r.outputComplete === null).length });
  const file = writeResult({
    gate: "G14",
    pass,
    primary: "late-delivered",
    measurements: [
      { name: "late-delivered", unit: "bytes", samples: late.map((r) => r.delivered) },
      { name: "late-written", unit: "bytes", samples: late.map((r) => r.wrote) },
      { name: "paused-delivered", unit: "bytes", samples: paused.map((r) => r.delivered) },
      { name: "paused-written", unit: "bytes", samples: paused.map((r) => r.wrote) },
      { name: "hup-delivered", unit: "bytes", samples: hup.map((r) => r.delivered) },
      { name: "hup-written", unit: "bytes", samples: hup.map((r) => r.wrote) },
    ],
    labels: {
      lateOutputComplete: tally(late),
      pausedOutputComplete: tally(paused),
      hupOutputComplete: tally(hup),
      hupKilled: String(hup.filter((r) => r.killed).length),
      hupTreeClean: String(hup.filter((r) => r.treeClean).length),
      hupShort: String(hup.filter((r) => r.delivered < r.wrote).length),
      failures: JSON.stringify(failures.slice(0, 20)),
    },
  });
  return verdict("G14", pass, `late: output_complete ${tally(late)}; paused: ${tally(paused)}; hup: ${tally(hup)}, killed ${hup.filter((r) => r.killed).length}, short ${hup.filter((r) => r.delivered < r.wrote).length}; ${failures.length} untruthful`, file);
}
