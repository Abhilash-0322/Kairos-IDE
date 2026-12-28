// The client half of the bridge (M13 section 9.3): ksp.call offers the 1.9a
// allowlist minus event.subscribe, and attention.set only with op
// acknowledge. The Rust relay is the gate; this is the client convenience.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CALLABLE_TYPES, createBridge } from "../dist/renderer/bridge/create.js";

/** CONTROL_REQUESTS from the Rust relay's policy, read from its source. */
function rustControlRequests() {
  const source = readFileSync(new URL("../src-tauri/src/ksp/policy.rs", import.meta.url), "utf8");
  const list = /pub const CONTROL_REQUESTS: &\[&str\] = &\[([\s\S]*?)\];/.exec(source);
  assert.ok(list, "policy.rs declares CONTROL_REQUESTS");
  return [...list[1].replace(/\/\/.*$/gm, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

function bridgeWith(requests) {
  return createBridge({
    open: async () => {
      let done;
      const conn = { closed: new Promise((resolve) => { done = resolve; }), close: () => done(), event() {}, input() {},
        request: async (type, body) => {
          requests.push({ type, body });
          if (type === "event.subscribe") return { ok: true, body: { subscription_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708196", cursor: "c0" } };
          return { ok: true, body: { echoed: type } };
        } };
      return { conn, hello: { daemon_epoch: 1, daemon_state: "ready" } };
    },
    daemonStatus: async () => ({ state: "ready", remediation: null }),
    daemonEnsureStarted: async () => ({ state: "ready", remediation: null }),
    securityReport: async () => ({}),
  });
}

test("ksp.call forwards allowlisted types and refuses the rest locally", async (t) => {
  const requests = [];
  const bridge = bridgeWith(requests);
  t.after(() => bridge.dispose());
  assert.deepEqual(await bridge.ksp.call("project.list", { cursor: null, limit: 10 }), { echoed: "project.list" });
  assert.deepEqual(await bridge.ksp.call("attention.set", { op: "acknowledge" }), { echoed: "attention.set" });
  for (const [type, body] of [["agent.report", {}], ["event.subscribe", { after: null, types: null }], ["attention.set", { op: "raise" }], ["session.attach", {}]]) {
    await assert.rejects(bridge.ksp.call(type, body), (error) => error.code === "E_IPC_DENIED");
  }
  assert.deepEqual(requests.map((r) => r.type), ["project.list", "attention.set"]);
});

test("beginLoad subscribes over the same control connection", async (t) => {
  const requests = [];
  const bridge = bridgeWith(requests);
  t.after(() => bridge.dispose());
  const { load_id } = await bridge.ksp.beginLoad();
  assert.match(load_id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(requests, [{ type: "event.subscribe", body: { after: null, types: null } }]);
});

test("CALLABLE_TYPES equals the Rust relay's CONTROL_REQUESTS minus the internal event.subscribe", () => {
  const rust = rustControlRequests();
  assert.ok(rust.includes("event.subscribe"));
  assert.deepEqual([...CALLABLE_TYPES].sort(), rust.filter((type) => type !== "event.subscribe").sort());
  assert.equal(CALLABLE_TYPES.has("event.subscribe"), false);
});

test("ksp.call forwards every KAI-091 lane contract control entry", async (t) => {
  const kai091 = ["task.create", "task.update", "project.create", "project.add_repository", "context.read", "session.list",
    "workspace.inspect", "file.list", "file.read", "file.stat", "file.save", "file.diff"];
  const requests = [];
  const bridge = bridgeWith(requests);
  t.after(() => bridge.dispose());
  for (const type of kai091) assert.deepEqual(await bridge.ksp.call(type, {}), { echoed: type });
  assert.deepEqual(requests.map((r) => r.type), kai091);
  for (const type of ["task.delete", "file.delete", "data.place"]) await assert.rejects(bridge.ksp.call(type, {}), (error) => error.code === "E_IPC_DENIED");
});

test("ksp.call forwards KAI-091 lane 10's agent.update and refuses the agent.updated event name", async (t) => {
  const requests = [];
  const bridge = bridgeWith(requests);
  t.after(() => bridge.dispose());
  assert.deepEqual(await bridge.ksp.call("agent.update", {}), { echoed: "agent.update" });
  assert.deepEqual(requests.map((r) => r.type), ["agent.update"]);
  await assert.rejects(bridge.ksp.call("agent.updated", {}), (error) => error.code === "E_IPC_DENIED");
});

test("Linux project chooser uses the desktop picker even with an old coordinator", async (t) => {
  let opened = false;
  const selections = [];
  const bridge = createBridge({
    open: async () => { opened = true; throw new Error("old coordinator"); },
    daemonStatus: async () => ({ state: "ready", remediation: null }),
    daemonEnsureStarted: async () => ({ state: "ready", remediation: null }),
    securityReport: async () => ({}),
    chooseProjectPath: async (kind, prompt) => {
      selections.push({ kind, prompt });
      return kind === "folder" ? ["/home/user/My project"] : [];
    },
  });
  t.after(() => bridge.dispose());
  assert.deepEqual(await bridge.ksp.call("project.choose_path", { kind: "folder", prompt: "Choose" }), { paths: ["/home/user/My project"] });
  assert.deepEqual(await bridge.ksp.call("project.choose_path", { kind: "documents", prompt: "Documents" }), { paths: [] });
  await assert.rejects(bridge.ksp.call("project.choose_path", { kind: "bad", prompt: "Choose" }));
  assert.deepEqual(selections, [{ kind: "folder", prompt: "Choose" }, { kind: "documents", prompt: "Documents" }]);
  assert.equal(opened, false);
});
