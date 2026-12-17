// ID: STR-LOG
// M2 section 3: the host log rotates at 10 MiB and keeps 3 files.
import { existsSync, statSync } from "node:fs";
import { spawnChild, startHost, uuid } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

const LIMIT = 10 * 1_024 * 1_024;

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const files = () => [host.logFile, `${host.logFile}.1`, `${host.logFile}.2`, `${host.logFile}.3`].map((f) => (existsSync(f) ? statSync(f).size : null));
  try {
    const kid = await spawnChild(c, "sleep");
    // Each refused input frame writes one short log line with codes only.
    // Each refused frame also queues an input_ack error to this controller. Waiting on a
    // ping every 200 frames keeps that backlog inside control_reserve (M2 §8.3 rule 4).
    const burst = async (count) => {
      for (let i = 0; i < count; i += 1) {
        c.input({ ...kid.key, session_id: uuid() }, 1, 1, "x");
        if (i % 200 === 199) {
          await c.request("host.ping", {});
          c.events.length = 0;
        }
      }
      await c.request("host.ping", {});
    };
    let frames = 0;
    while (files()[2] === null && frames < 2_000_000) {
      await burst(5_000);
      frames += 5_000;
    }
    await burst(20_000);
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  } finally {
    await c.close();
  }
  const sizes = files();
  await host.stop();
  const pass = sizes[0] !== null && sizes[1] !== null && sizes[2] !== null && sizes[3] === null && sizes.slice(0, 3).every((s) => s <= LIMIT);
  const file = writeResult({ gate: "LOG", pass, primary: "log-bytes", measurements: [{ name: "log-bytes", unit: "bytes", samples: sizes.map((s) => s ?? -1), labels: { order: "log,.1,.2,.3" } }] });
  return verdict("LOG", pass, `log file sizes ${JSON.stringify(sizes)} (limit ${LIMIT}, 3 files)`, file);
}
