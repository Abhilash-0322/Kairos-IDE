// Renderer rendering checks (M16-C3's shape; M20-C5 on the app list row):
// every agent row shows source and age through the shared formatter, stale
// renders stale, a missing status renders "status unknown", and an unverified
// completion claims without attention styling. renderToStaticMarkup runs no
// effects, so the ListModel is loaded beforehand with the fake bridge.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { App } from "../dist/renderer/App.js";
import { Sidebar } from "../dist/renderer/Sidebar.js";
import { ListModel } from "../dist/renderer/load.js";
import { FakeBridge, PROJECT, agentView, statusView, taskView } from "./fake-bridge.mjs";

test("the app gates on the daemon before loading", () => {
  const bridge = new FakeBridge();
  bridge.daemonStatus = { state: "failed", remediation: "unit test remediation" };
  const html = renderToStaticMarkup(createElement(App, { bridge }));
  assert.match(html, /Coordinator (starting|unavailable)/);
});

test("renderer bundle exists", () => {
  assert.ok(existsSync(new URL("../dist-renderer/index.html", import.meta.url)));
});

test("the production renderer bundle exposes no live-run probe (VITE_KAIROS_PROBE is compile-time only)", () => {
  const assets = new URL("../dist-renderer/assets/", import.meta.url);
  const bundle = readdirSync(assets).filter((f) => f.endsWith(".js")).map((f) => readFileSync(new URL(f, assets), "utf8")).join("\n");
  assert.ok(bundle.length > 100_000, "the built renderer bundle was read");
  for (const name of ["__kairosTerminalProbe", "__kairosSendTap", "__kairosChannelTap", "kairos:probe", "desktop_probe", "captureGrid", "__kairosFaults", "__kairosPortTap"]) {
    assert.equal(bundle.includes(name), false, `${name} is in the production bundle`);
  }
});

test("the production renderer bundle carries no demo bridge, fixtures, or entry (KAI-091: dev-only)", () => {
  // Strings that survive minification: the marker, the page global, and fixture text.
  const markers = ["kairos-demo-bridge", "__kairosDemo", "kairos-demo", "demo shell: received", "Codex (demo transcript)"];
  const demo = new URL("./live/demo/", import.meta.url);
  const source = readdirSync(demo).filter((f) => /\.(mjs|ts)$/.test(f)).map((f) => readFileSync(new URL(f, demo), "utf8")).join("\n");
  const built = new URL("../dist-renderer/", import.meta.url);
  const files = readdirSync(built, { recursive: true }).map(String);
  const bundle = files.filter((f) => /\.(js|css|html)$/.test(f)).map((f) => readFileSync(new URL(f, built), "utf8")).join("\n");
  assert.ok(bundle.length > 100_000, "the built renderer bundle was read");
  for (const name of markers) {
    assert.ok(source.includes(name), `${name} no longer appears in the demo sources; update this list`);
    assert.equal(bundle.includes(name), false, `${name} is in the production bundle`);
  }
  assert.deepEqual(files.filter((f) => /demo/i.test(f)), [], "no demo file is in the production output");
});

async function loadedSidebar(tasks) {
  const bridge = new FakeBridge();
  bridge.on("project.list", async () => ({ projects: [PROJECT], next_cursor: null }));
  bridge.on("task.list", async () => ({ tasks: tasks.map((t) => ({ ...t, agents: undefined, attention: undefined })), next_cursor: null }));
  bridge.on("task.get", async (body) => ({ task: tasks.find((t) => t.task_id === body.task_id) }));
  bridge.on("attention.list", async () => ({ records: [], next_cursor: null }));
  const model = new ListModel(bridge);
  await model.load();
  const html = renderToStaticMarkup(createElement(Sidebar, { bridge, model, selectedAgentId: null, onOpenAgent: () => {} }));
  return html;
}

test("agent rows render the state and its age; the tooltip keeps the source; stale renders stale; unknown stays unknown", async () => {
  const fresh = agentView({ agent_id: "a1", status: statusView({ state: "waiting_approval", source: "hook" }) });
  const stale = agentView({ agent_id: "a2", status: statusView({ state: "waiting_input", stale: true }) });
  const unknown = agentView({ agent_id: "a3", status: null });
  const html = await loadedSidebar([taskView({ task_id: "t1", agents: [fresh, stale, unknown] })]);
  assert.match(html, />needs approval · \d+ [a-z]+</);
  assert.match(html, /title="needs approval · hook · /);
  assert.match(html, />idle, stale · /);
  assert.match(html, /status unknown/);
  assert.match(html, /Task one/);
  assert.match(html, /in-progress/);
});

test("an unverified completion claims without attention styling; a verified one completes", async () => {
  const claimed = agentView({ agent_id: "a1", latest_completion: { completion_id: "c1", claimed_outcome: "done it", validation_artifacts: [], verified: false, failing_rules: [] } });
  const verified = agentView({ agent_id: "a2", latest_completion: { completion_id: "c2", claimed_outcome: "shipped", validation_artifacts: [], verified: true, failing_rules: [] } });
  const html = await loadedSidebar([taskView({ task_id: "t1", agents: [claimed, verified] })]);
  assert.match(html, /claimed, not verified/);
  // Rule 4 text comes from the shared formatter (M20-C14): a verified completion shows its
  // claimed outcome beside its validation artifacts.
  assert.match(html, /claimed, not verified: done it/);
  assert.match(html, />shipped · evidence: </);
});

test("KAI-231: open attention marks the row, with no count beside its state", async () => {
  const record = { attention_id: "n1", kind: "waiting_approval", summary: "approve?", resolved_at: null };
  const html = await loadedSidebar([taskView({ task_id: "t1", agents: [agentView({ agent_id: "a1", attention: [record] })] })]);
  assert.match(html, /class="agent-row fq-agent[^"]* needs-attention"/);
  assert.doesNotMatch(html, /1 · needs approval/);
});

// KAI-087 shell stubs: the AppKit-style regions render their slots, and the
// sidebar column follows the visibility toggle.
test("the shell renders sidebar, toolbar, status bar, and inspector slots", async () => {
  const { AppShell } = await import("../dist/renderer/shell/AppShell.js");
  const html = renderToStaticMarkup(
    createElement(AppShell, {
      sidebar: createElement("div", null, "slot-sidebar"),
      toolbar: createElement("div", null, "slot-toolbar"),
      content: createElement("div", null, "slot-content"),
      inspector: createElement("div", null, "slot-inspector"),
      statusBar: createElement("div", null, "slot-status"),
    }),
  );
  assert.match(html, /shell-sidebar/);
  assert.match(html, /slot-sidebar/);
  assert.match(html, /slot-toolbar/);
  assert.match(html, /slot-content/);
  assert.match(html, /slot-inspector/);
  assert.match(html, /slot-status/);
});

test("the shell hides the sidebar and the omitted inspector", async () => {
  const { AppShell } = await import("../dist/renderer/shell/AppShell.js");
  const html = renderToStaticMarkup(
    createElement(AppShell, {
      sidebarVisible: false,
      sidebar: createElement("div", null, "slot-sidebar"),
      content: createElement("div", null, "slot-content"),
    }),
  );
  assert.doesNotMatch(html, /shell-sidebar/);
  assert.doesNotMatch(html, /shell-inspector/);
  assert.match(html, /slot-content/);
});
