// KAI-099 review finding I1: `start_args` (the first prompt) ride a fresh launch only. Codex, Kimi
// and generic launchSpec append them as the last argv words; resumeSpec never carries them, so a
// resumed agent is never sent its old prompt again. Forbidden flags and the size cap apply.
import assert from "node:assert/strict";
import { test } from "node:test";
import { START_ARGS_MAX_BYTES, codexAdapter, genericAdapter, isRefusal, kimiAdapter, loadManifest, storedArgv } from "@kairos/providers";

const manifest = loadManifest();
const codex = manifest.find((e) => e.provider === "codex");
const kimi = manifest.find((e) => e.provider === "kimi");
const generic = manifest.find((e) => e.provider === "generic");
const SID = "0193a0c0-0000-7000-8000-0000000000aa";
const THREAD = "0193a0c0-0000-7000-8000-0000000000bb";
const BASE = { session_id: SID, runtime_epoch: 1, cwd: "/Users/x/kairos/worktrees/kai-1" };
const CODEX = { ...BASE, binary: "/opt/homebrew/bin/codex", codex_home: "/Users/x/.codex", runtime_version: "0.165.0" };
const KIMI = { ...BASE, binary: "/Users/x/.kimi-code/bin/kimi" };
const CLAUDE = ["/bin/zsh", "-lc", 'exec claude "$@"', "claude", "--model", "opus", "--effort", "high"];
const PROMPT = "Fix the login redirect";

const cases = [
  ["codex", codexAdapter, CODEX, codex, { provider_session_id: THREAD }],
  ["kimi", kimiAdapter, KIMI, kimi, { provider_session_id: "session_5faeebce-a084-425c-97f2-7c04b99e988f" }],
  ["generic", genericAdapter, { ...BASE, argv: CLAUDE }, generic, { provider_session_id: null }],
];

for (const [name, adapter, req, entry, resume] of cases) {
  test(`${name}: launchSpec appends start_args last; resumeSpec never carries them`, () => {
    const launch = adapter.launchSpec({ ...req, argv: req.argv ?? ["--search"], start_args: ["--", `-${PROMPT}`] }, entry);
    assert.ok(!isRefusal(launch), JSON.stringify(launch));
    assert.deepEqual(storedArgv(launch).slice(-2), ["--", `-${PROMPT}`], "the prompt is the last argv word");
    const resumed = adapter.resumeSpec({ ...req, argv: req.argv ?? ["--search"], start_args: [PROMPT], ...resume }, entry);
    assert.ok(!isRefusal(resumed), JSON.stringify(resumed));
    assert.equal(storedArgv(resumed).includes(PROMPT), false, "a resume never re-sends the first prompt");
  });

  test(`${name}: malformed start_args refuse E_INVALID_ARGUMENT`, () => {
    for (const bad of ["prompt", [1], ["a\0b"], ["x".repeat(START_ARGS_MAX_BYTES + 1)]]) {
      const refused = adapter.launchSpec({ ...req, start_args: bad }, entry);
      assert.ok(isRefusal(refused), JSON.stringify(bad).slice(0, 40));
      assert.equal(refused.code, "E_INVALID_ARGUMENT");
    }
    assert.ok(!isRefusal(adapter.launchSpec({ ...req, start_args: ["é".repeat(START_ARGS_MAX_BYTES / 2)] }, entry)), "64 KiB of UTF-8 is allowed");
  });
}

test("generic: the renderer's Claude wiring ends with the prompt, and a relaunch reruns argv alone", () => {
  const launch = genericAdapter.launchSpec({ ...BASE, argv: CLAUDE, start_args: [PROMPT] }, generic);
  assert.deepEqual(storedArgv(launch), [...CLAUDE, PROMPT]);
  const relaunch = genericAdapter.resumeSpec({ ...BASE, argv: CLAUDE, start_args: [PROMPT], provider_session_id: null }, generic);
  assert.deepEqual(storedArgv(relaunch), CLAUDE);
});

test("forbidden flags in start_args refuse, for Codex and for a Kimi manifest that forbids one", () => {
  const r = codexAdapter.launchSpec({ ...CODEX, start_args: ["--yolo"] }, codex);
  assert.ok(isRefusal(r));
  assert.equal(r.code, "E_FORBIDDEN_FLAG");
  const withForbidden = structuredClone(kimi);
  withForbidden.launch.forbidden_flags = { value: ["--environment"], state: "verified-local", source: "test" };
  const k = kimiAdapter.launchSpec({ ...KIMI, start_args: ["--environment=prod"] }, withForbidden);
  assert.ok(isRefusal(k));
  assert.equal(k.code, "E_FORBIDDEN_FLAG");
});

test("codex: start_args ride after the user's argv under an unreviewed version too", async () => {
  const unknown = (await codexAdapter.probe({ os: "macos", binary: CODEX.binary, run: async () => ({ code: 0, stdout: "codex-cli 0.199.0", stderr: "", timedOut: false }) })).entry;
  assert.deepEqual(storedArgv(codexAdapter.launchSpec({ ...CODEX, argv: ["--search"], start_args: [PROMPT] }, unknown)), [CODEX.binary, "--search", PROMPT]);
});
