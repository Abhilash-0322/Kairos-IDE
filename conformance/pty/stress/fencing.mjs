// ID: STR-C13
// G12, M2-C13, KAI-010 SC4: 1,000 randomized stale-actor attempts are all refused with the
// specified code and change nothing.
import { Client } from "../lib/client.mjs";
import { spawnChild, startHost } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect({ epoch: 100 });
  const counts = { epoch: 0, controller: 0, lease: 0 };
  const failures = [];
  try {
    const kid = await spawnChild(c, "echo");
    await c.waitOutput(kid.key, "READY;");
    await c.request("lease.set", { ...kid.key, lease_gen: 50 });
    const before = (await c.request("session.list", {})).sessions[0];
    for (let i = 0; i < 1_000; i += 1) {
      const kind = ["epoch", "controller", "lease"][Math.floor(Math.random() * 3)];
      counts[kind] += 1;
      if (kind === "epoch") {
        const wrong = { ...kid.key, runtime_epoch: 2 + Math.floor(Math.random() * 1_000) };
        const op = Math.floor(Math.random() * 3);
        const response = op === 0
          ? await c.requestRaw("pty.resize", { ...wrong, cols: 99, rows: 9, lease_gen: 50 })
          : op === 1
            ? await c.requestRaw("pty.terminate", { ...wrong, grace_ms: 0 })
            : await c.requestRaw("lease.set", { ...wrong, lease_gen: 99 });
        if (response.error?.code !== "E_STALE_EPOCH") {
          failures.push(`stale epoch: ${JSON.stringify(response)}`);
        }
      } else if (kind === "controller") {
        const stale = await Client.connect(host.endpoint, { token: host.token, hello: false });
        const response = await stale.requestRaw("host.hello", { protocol: { major: 1, minor: 0 }, role: "controller", controller_epoch: 1 + Math.floor(Math.random() * 99), token: host.token, capabilities: [], client: { name: "x", version: "1" } });
        if (response.error?.code !== "E_FENCED") {
          failures.push(`stale controller: ${JSON.stringify(response)}`);
        }
        await stale.close();
      } else {
        const lease = 1 + Math.floor(Math.random() * 49);
        if (Math.random() < 0.5) {
          const response = await c.requestRaw("pty.resize", { ...kid.key, cols: 99, rows: 9, lease_gen: lease });
          if (response.error?.code !== "E_LEASE_FENCED") {
            failures.push(`stale lease resize: ${JSON.stringify(response)}`);
          }
        } else {
          const from = c.events.length;
          c.input(kid.key, before.last_input_seq + 1, lease, "X");
          const ack = await c.waitEvent("pty.input_ack", (b) => b.session_id === kid.key.session_id, 2_000, "ack", from);
          if (ack.body.error !== "E_LEASE_FENCED") {
            failures.push(`stale lease input: ${JSON.stringify(ack.body)}`);
          }
        }
      }
    }
    const after = (await c.request("session.list", {})).sessions[0];
    for (const field of ["state", "cols", "rows", "lease_gen", "last_input_seq", "runtime_epoch"]) {
      if (after[field] !== before[field]) {
        failures.push(`side effect: ${field} ${before[field]} -> ${after[field]}`);
      }
    }
    if (kid.stream.text.includes("X")) {
      failures.push("side effect: fenced input reached the PTY");
    }
    await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
  } finally {
    await c.close();
    await host.stop();
  }
  const pass = failures.length === 0;
  const file = writeResult({ gate: "G12", pass, primary: "attempts", measurements: [{ name: "attempts", unit: "count", samples: [counts.epoch, counts.controller, counts.lease], labels: { order: "stale-epoch,stale-controller,stale-lease" } }], labels: { failures: JSON.stringify(failures.slice(0, 20)) } });
  return verdict("G12", pass, `1,000 attempts (${JSON.stringify(counts)}), ${failures.length} not refused or with side effects`, file);
}
