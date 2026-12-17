// The KairosBridge over the gateway (strategy 6.6) and its terminal port:
// access-level gating before a round trip, attention acknowledge, the
// snapshot attach, the writer lease (held by the Mac until taken over), input
// through the lease, fencing, and that the phone never resizes the Mac.
import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledge, acknowledgeBody } from "../dist-node/attention.js";
import { createRemoteBridge } from "../dist-node/bridge.js";
import { HomeModel, needsYou } from "../dist-node/model.js";
import { MOCK_IDS } from "../dev/mock-gateway.mjs";
import { control, pairedFixture, waitFor } from "./helpers.mjs";

async function online(t, access) {
  const fx = await pairedFixture(t, access);
  const { c } = control(fx);
  t.after(() => c.stop());
  c.start();
  await waitFor(() => c.state.state === "online", { label: "online" });
  return { ...fx, control: c, bridge: createRemoteBridge(c, fx.open) };
}

function portMessages(port) {
  const messages = [];
  port.onMessage((m) => messages.push(m));
  return messages;
}

test("an observe device can read but is refused respond and operate calls before any round trip", async (t) => {
  const fx = await online(t, "observe");
  assert.equal(fx.control.state.whoami.access, "observe");
  const projects = await fx.bridge.ksp.call("project.list", { cursor: null, limit: 10 });
  assert.equal(projects.projects[0].name, "Kairos");
  for (const [type, body] of [["attention.set", { op: "acknowledge" }], ["status.feedback", {}], ["session.terminate", {}], ["device.revoke", {}], ["remote.configure", {}]]) {
    await assert.rejects(fx.bridge.ksp.call(type, body), (e) => e.code === "E_ACCESS_LEVEL", type);
  }
});

test("a respond device acknowledges with { command_id, op: acknowledge, attention_id } and nothing else", async (t) => {
  const fx = await online(t, "respond");
  const record = fx.gateway.world.tasks[2].agents[0].attention[0];
  const body = acknowledgeBody(record, "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196");
  assert.deepEqual(body, { command_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", op: "acknowledge", attention_id: record.attention_id });
  await acknowledge((type, b) => fx.bridge.ksp.call(type, b), record);
  assert.equal(record.resolution, "acknowledged");
  await assert.rejects(fx.bridge.ksp.call("attention.set", { op: "raise" }), (e) => e.code === "E_ACCESS_LEVEL", "raise stays with agents");
  await assert.rejects(fx.bridge.ksp.call("lease.acquire", {}), (e) => e.code === "E_ACCESS_LEVEL");
});

test("Home loads Needs you first and follows the acknowledge event without a reload", async (t) => {
  const fx = await online(t, "respond");
  const model = new HomeModel(fx.bridge);
  t.after(() => model.dispose());
  await model.load();
  assert.equal(model.current.phase, "ready");
  const items = needsYou(model.current);
  assert.deepEqual(items.map((i) => i.record.kind), ["completed", "waiting_approval"], "oldest first");
  assert.equal(items[1].agent.agent_id, MOCK_IDS.agents[0]);
  await acknowledge((type, b) => fx.bridge.ksp.call(type, b), items[0].record);
  await waitFor(() => needsYou(model.current).length === 1, { label: "acknowledged record leaves Needs you" });
  fx.gateway.raiseAttention(1, "waiting_input", "Which base branch?");
  await waitFor(() => needsYou(model.current).length === 2, { label: "raised record arrives by event" });
});

test("the terminal attaches from a verified snapshot and stays read-only until the lease is taken", async (t) => {
  const fx = await online(t, "operate");
  const key = { session_id: MOCK_IDS.sessions[0], runtime_epoch: 1 };
  const port = await fx.bridge.ksp.openTerminal(key);
  t.after(() => port.close());
  const messages = portMessages(port);
  port.post({ kind: "attach", after_seq: null });
  await waitFor(() => messages.some((m) => m.kind === "attached") && messages.some((m) => m.kind === "snapshot_chunk"), { label: "attach and chunks" });
  const attached = messages.find((m) => m.kind === "attached");
  assert.equal(attached.mode, "snapshot");
  assert.equal(attached.first_seq, attached.snapshot.seq + 1);
  // Input before a lease is dropped locally: nothing reaches the Mac.
  const before = fx.gateway.world.terminals.get(key.session_id).seq;
  port.post({ kind: "input", bytes: new TextEncoder().encode("x").buffer });
  port.post({ kind: "resize", cols: 40, rows: 20 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fx.gateway.world.terminals.get(key.session_id).seq, before, "no input without the lease");
  // The Mac holds the lease: a plain request is refused, a takeover wins.
  port.post({ kind: "lease", takeover: false });
  await waitFor(() => messages.some((m) => m.kind === "lease_error"), { label: "lease held by the Mac" });
  assert.equal(messages.find((m) => m.kind === "lease_error").code, "E_LEASE_HELD");
  port.post({ kind: "lease", takeover: true });
  await waitFor(() => messages.some((m) => m.kind === "lease"), { label: "lease granted" });
  port.post({ kind: "input", bytes: new TextEncoder().encode("y\r").buffer });
  await waitFor(() => messages.some((m) => m.kind === "input_ack" && m.error === undefined), { label: "input acked" });
  await waitFor(() => messages.some((m) => m.kind === "output"), { label: "echoed output" });
  // The Mac takes it back: the next input is fenced, and the view is told.
  fx.gateway.world.terminals.get(key.session_id).leaseHolder = "desktop";
  port.post({ kind: "input", bytes: new TextEncoder().encode("z").buffer });
  await waitFor(() => messages.some((m) => m.kind === "input_ack" && m.error === "E_LEASE_FENCED"), { label: "fenced" });
  const term = fx.gateway.world.terminals.get(key.session_id);
  assert.ok(!term.screen.includes("z"), "fenced input never reached the terminal");
});

test("an operate device's terminal closes with a closed message when the connection drops", async (t) => {
  const fx = await online(t, "operate");
  const port = await fx.bridge.ksp.openTerminal({ session_id: MOCK_IDS.sessions[1], runtime_epoch: 1 });
  const messages = portMessages(port);
  let closed = false;
  port.onClose(() => { closed = true; });
  port.post({ kind: "attach", after_seq: null });
  await waitFor(() => messages.some((m) => m.kind === "attached"));
  fx.gateway.dropAll();
  await waitFor(() => closed, { label: "port closed" });
  assert.ok(messages.some((m) => m.kind === "closed"), "the view hears closed before the port ends");
});

test("a reattach after a drop resumes from the applied sequence in tail mode", async (t) => {
  const fx = await online(t, "observe");
  const key = { session_id: MOCK_IDS.sessions[1], runtime_epoch: 1 };
  let port = await fx.bridge.ksp.openTerminal(key);
  let messages = portMessages(port);
  port.post({ kind: "attach", after_seq: null });
  await waitFor(() => messages.some((m) => m.kind === "attached"));
  fx.gateway.terminalOutput(1, "one");
  await waitFor(() => messages.some((m) => m.kind === "output"));
  const applied = messages.find((m) => m.kind === "output").seq;
  port.close();
  fx.gateway.terminalOutput(1, "two");
  port = await fx.bridge.ksp.openTerminal(key);
  t.after(() => port.close());
  messages = portMessages(port);
  port.post({ kind: "attach", after_seq: applied });
  await waitFor(() => messages.some((m) => m.kind === "attached") && messages.some((m) => m.kind === "output"), { label: "tail replay" });
  assert.equal(messages.find((m) => m.kind === "attached").mode, "tail");
  assert.deepEqual(messages.filter((m) => m.kind === "output").map((m) => new TextDecoder().decode(m.bytes)), ["two"]);
});
