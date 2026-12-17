// ID: STR-C11
// G9, M2-C11, KAI-006 SC16: the driver is killed mid-session; sessions keep running and a
// new driver at controller_epoch + 1 resumes each with contiguous seq and counters.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { NODE, REPO, shortDir, startHost } from "../lib/harness.mjs";
import { killMarked } from "../lib/proc.mjs";
import { verdict, writeResult } from "./common.mjs";

function counterGap(text) {
  const values = [...text.matchAll(/C(\d+);/g)].map((m) => Number(m[1]));
  for (let i = 1; i < values.length; i += 1) {
    if (values[i] !== values[i - 1] + 1) {
      return `C${values[i - 1]} then C${values[i]}`;
    }
  }
  return null;
}

export async function run() {
  const host = await startHost({ model: "none" });
  const out = join(shortDir("kdd"), "driver.json");
  const failures = [];
  let resumeMs = 0;
  try {
    const driver = spawn(NODE, [join(REPO, "conformance/pty/lib/subdriver.mjs"), host.endpoint, host.token, "10", out, "4"], { stdio: "ignore" });
    const read = () => (existsSync(out) ? JSON.parse(readFileSync(out, "utf8")) : null);
    for (let i = 0; i < 400; i += 1) {
      const state = read();
      if (state?.state.length === 4 && state.state.every((s) => s.lastSeq >= 20)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    driver.kill("SIGKILL");
    await new Promise((resolve) => driver.once("exit", resolve));
    const seen = read();
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const started = performance.now();
    const c = await host.connect({ epoch: 11 });
    const list = await c.request("session.list", {});
    for (const s of seen.state) {
      const row = list.sessions.find((r) => r.session_id === s.key.session_id);
      if (row?.state !== "running") {
        failures.push(`${s.key.session_id} is ${row?.state}`);
        continue;
      }
      await c.subscribe(s.key, { from: s.lastSeq + 1 });
    }
    await c.until(() => seen.state.every((s) => c.stream(s.key).events.length >= 20), 10_000, "resumed streams flow");
    resumeMs = performance.now() - started;
    for (const s of seen.state) {
      const resumed = c.stream(s.key);
      if (resumed.events[0]?.seq !== s.lastSeq + 1) {
        failures.push(`seq resumed at ${resumed.events[0]?.seq}, expected ${s.lastSeq + 1}`);
      }
      const gap = counterGap(s.text + resumed.text);
      if (gap) {
        failures.push(gap);
      }
      await c.request("pty.terminate", { ...s.key, grace_ms: 0 });
      await killMarked(s.mark);
    }
    failures.push(...c.auditErrors, ...seen.audit);
    await c.close();
  } finally {
    await host.stop();
  }
  const pass = failures.length === 0;
  const file = writeResult({ gate: "G9", pass, primary: "reattach", measurements: [{ name: "reattach", unit: "ms", samples: [resumeMs] }], labels: { failures: JSON.stringify(failures) } });
  return verdict("G9", pass, `4 sessions survived the driver; ${failures.length} failures`, file);
}
