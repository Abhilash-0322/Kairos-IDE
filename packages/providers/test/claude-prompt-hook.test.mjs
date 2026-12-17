// KAI-104: Claude's prompt hook (KAI-103) must fire even when the user's ~/.claude/settings.json
// sets "disableAllHooks": true. The --settings JSON Kairos passes says "disableAllHooks": false, and
// flag-level settings outrank user settings, so typed prompts reach extraction and live status.
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudePromptHookSettings, genericAdapter, loadManifest } from "@kairos/providers";

const generic = loadManifest().find((e) => e.provider === "generic");
const HOOK = { node: "/usr/bin/node", script: "/S/client.mjs", socket: "/S/ksp.sock" };
const REQ = { session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 3, cwd: "/w", argv: ["claude", "--model", "haiku"], prompt_hook: HOOK };

const settingsOf = (spec) => {
  const at = spec.argv.findIndex((w) => w.literal === "--settings");
  assert.ok(at >= 0, "the launch carries --settings");
  return JSON.parse(spec.argv[at + 1].with_hook_token);
};

test("claudePromptHookSettings turns hooks back on beside its one UserPromptSubmit hook", () => {
  const settings = JSON.parse(claudePromptHookSettings(HOOK, REQ.session_id, REQ.runtime_epoch));
  assert.equal(settings.disableAllHooks, false);
  assert.deepEqual(Object.keys(settings).sort(), ["disableAllHooks", "hooks"], "nothing else is set");
  assert.deepEqual(Object.keys(settings.hooks), ["UserPromptSubmit"]);
});

test("a generic launch and its relaunch both pass disableAllHooks false", () => {
  assert.equal(settingsOf(genericAdapter.launchSpec({ ...REQ, start_args: ["hello"] }, generic)).disableAllHooks, false);
  assert.equal(settingsOf(genericAdapter.resumeSpec({ ...REQ }, generic)).disableAllHooks, false);
});
