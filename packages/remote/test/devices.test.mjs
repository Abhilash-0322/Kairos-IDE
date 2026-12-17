// KAI-190: tailnet devices for New Task's Device box. Self comes first, then peers by name; an
// iPhone is listed but not a desktop; an offline peer keeps its last-seen time; a stopped node
// counts nobody as online.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RemoteError, isDesktopOs, parseDevices, readDevices } from "@kairos/remote";
import { BREW, TIMED_OUT, exit, fakeRunner, fixture, ok } from "./helpers.mjs";

test("parseDevices: self first, peers by name, desktop flag, last seen only when offline", () => {
  const { backendState, devices } = parseDevices(fixture("status-peers.json"));
  assert.equal(backendState, "Running");
  assert.deepEqual(devices.map((d) => [d.id, d.name, d.os, d.desktop, d.online, d.self, d.lastSeen]), [
    ["nExample1CNTRL", "mac", "macOS", true, true, true, null],
    ["nExample4CNTRL", "iphone", "iOS", false, true, false, null],
    ["nExample3CNTRL", "linux-tower", "linux", true, false, false, "2026-10-16T11:39:03.100Z"],
    ["nExample2CNTRL", "owner’s Mac mini", "macOS", true, true, false, null],
  ]);
  assert.equal(devices[3].dnsName, "mac-mini.example-tailnet.ts.net");
  assert.deepEqual(devices[3].tailscaleIps, ["100.64.0.2"]);
});

test("parseDevices: a stopped node lists its peers as offline, itself included", () => {
  const stopped = JSON.parse(fixture("status-peers.json"));
  stopped.BackendState = "Stopped";
  const { devices } = parseDevices(JSON.stringify(stopped));
  assert.ok(devices.every((d) => d.online === false));
});

test("isDesktopOs: computers yes, phones and TVs no", () => {
  for (const os of ["macOS", "linux", "windows", "Windows"]) assert.equal(isDesktopOs(os), true, os);
  for (const os of ["iOS", "android", "tvOS", ""]) assert.equal(isDesktopOs(os), false, os);
});

test("readDevices: runs status --json with the binary's env; failures become fixed codes", async () => {
  const { runner, calls } = fakeRunner({ "status --json": ok(fixture("status-peers.json")) });
  const read = await readDevices(BREW, runner);
  assert.equal(read.devices.length, 4);
  assert.deepEqual(calls[0].args, ["status", "--json"]);
  await assert.rejects(readDevices(BREW, fakeRunner({ "status --json": TIMED_OUT }).runner), (e) => e instanceof RemoteError && e.code === "E_TAILSCALE_STOPPED");
  await assert.rejects(readDevices(BREW, fakeRunner({ "status --json": exit(1, "failed to connect to local tailscaled") }).runner), (e) => e instanceof RemoteError && e.code === "E_TAILSCALE_STOPPED");
  assert.throws(() => parseDevices("not json"), (e) => e instanceof RemoteError);
});
