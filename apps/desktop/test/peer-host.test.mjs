// KAI-193 lane L5 (M21 section 8): another Mac's agent in the desktop tracker, the agent pane's
// helpers, and the phone (which renders the same AgentRow inside TaskCard): the host badge, the
// owner's last-sent state with its age (never a live status), actions off while the owner is
// offline, and New Task's Device box sending a launch on another Mac through owner.request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { clockText, hostBadge, hostStateText, hostTagOf, offlineText, ownerBlocked } from "../dist/renderer/peer-host.js";
import { AgentRow } from "../dist/renderer/queue/AgentRow.js";
import { launchTarget, parseLaunchDevices, selectable } from "../dist/renderer/queue/LaunchDevices.js";
import { remoteFirstPromptMessage } from "../dist/renderer/queue/Sheets.js";
import { FakeBridge, agentView } from "./fake-bridge.mjs";

const NOW = Date.now();
const iso = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();
const host = (patch = {}) => ({ host_id: "01a20000-0000-7000-8000-00000000aaaa", label: "MacBook", online: true, last_seen: iso(1), state: "running", state_at: iso(2), disabled_reason: null, ...patch });
const mirrored = (patch = {}) => agentView({ agent_id: "m1", runtime: null, status: null, title: "Remote agent", host: host(patch) });

test("hostTagOf reads the tag only from another Mac's rows", () => {
  assert.equal(hostTagOf(agentView()), null);
  assert.equal(hostTagOf({ host: {} }), null);
  assert.deepEqual(hostTagOf(mirrored()), host());
});

test("the badge says 'on MacBook' while connected and 'MacBook offline, last seen HH:MM' otherwise", () => {
  assert.deepEqual(hostBadge(host(), NOW).text, "on MacBook");
  assert.match(hostBadge(host(), NOW).title, /Last reported: running, 2 min ago/);
  const off = host({ online: false, last_seen: iso(30) });
  assert.equal(hostBadge(off, NOW).text, "MacBook offline");
  assert.equal(offlineText(off, NOW), `MacBook offline, last seen ${clockText(iso(30), NOW)}`);
  assert.match(clockText(iso(30), NOW), /^\d{2}:\d{2}$|^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}$/);
  assert.equal(hostStateText(host({ state: null }), NOW), null);
  assert.equal(ownerBlocked(agentView(), NOW), null, "this Mac's own agent is never blocked");
  assert.equal(ownerBlocked(mirrored(), NOW), null, "a connected owner takes the action");
  assert.match(ownerBlocked(mirrored({ online: false }), NOW), /^MacBook offline, last seen /);
});

test("AgentRow shows the host badge and the owner's last state, never 'status unknown' or a live pill", () => {
  const render = (agent, extra = {}) => renderToStaticMarkup(createElement(AgentRow, { bridge: new FakeBridge(), agent, selected: false, onOpen() {}, ...extra }));
  const online = render(mirrored());
  assert.match(online, /fq-host-badge[^"]*"[^>]*>on MacBook</);
  assert.match(online, /running, 2 min ago \(MacBook\)/);
  assert.doesNotMatch(online, /status unknown/);
  const offline = render(mirrored({ online: false, last_seen: iso(30) }), { compact: true });
  assert.match(offline, /fq-host-badge offline[^>]*>MacBook offline</);
  const own = render(agentView());
  assert.doesNotMatch(own, /fq-host-badge/, "this Mac's rows are unchanged");
});

test("Device box: a peer with the project is selectable and launches through owner.request; others keep kairosd's reason", async () => {
  const parsed = parseLaunchDevices({
    tailscale: { state: "running", note: null },
    devices: [
      { device_id: "n1", name: "MacBook", dns_name: null, os: "macOS", online: true, self: true, last_seen: null, launchable: true, reason: null },
      { device_id: "n2", name: "Mac Mini", dns_name: null, os: "macOS", online: true, self: false, last_seen: null, launchable: true, reason: null, host_id: "01a20000-0000-7000-8000-00000000bbbb" },
      { device_id: "n3", name: "Studio", dns_name: null, os: "macOS", online: true, self: false, last_seen: null, launchable: false, reason: "Kairos project isn't on Studio: Add it in Settings › Devices", host_id: "01a20000-0000-7000-8000-00000000cccc" },
    ],
    observed_at: new Date(NOW).toISOString(),
  });
  const [self, mini, studio] = parsed.devices;
  assert.deepEqual([selectable(mini), mini.hostId, selectable(studio), studio.reason], [true, "01a20000-0000-7000-8000-00000000bbbb", false, "Kairos project isn't on Studio: Add it in Settings › Devices"]);
  const bridge = new FakeBridge();
  bridge.on("owner.request", (body) => ({ forwarded: body }));
  const state = { phase: "ready", devices: parsed.devices, tailscale: parsed.tailscale };
  assert.equal(launchTarget(bridge, { state, selected: self }).remote, false);
  assert.equal(launchTarget(bridge, { state, selected: studio }).remote, false, "an unselectable row never routes");
  assert.equal(launchTarget(bridge, null).remote, false);
  const target = launchTarget(bridge, { state, selected: mini });
  assert.equal(target.remote, true);
  assert.equal(target.name, "Mac Mini");
  const answer = await target.bridge.ksp.call("session.create", { command_id: "01a26737-0000-7000-8000-000000000001", placement: { project_id: "p" } });
  assert.deepEqual(answer.forwarded, { command_id: "01a26737-0000-7000-8000-000000000001", host_id: "01a20000-0000-7000-8000-00000000bbbb", type: "session.create", body: { command_id: "01a26737-0000-7000-8000-000000000001", placement: { project_id: "p" } } });
  const read = await target.bridge.ksp.call("task.get", { task_id: "t" });
  assert.match(read.forwarded.command_id, /^[0-9a-f-]{36}$/, "a read gets a fresh command_id");
  assert.equal(typeof target.bridge.daemon.status, "function", "the routed bridge keeps the rest of the bridge");
  assert.match(remoteFirstPromptMessage("Mac Mini"), /opens on Mac Mini/);
});
