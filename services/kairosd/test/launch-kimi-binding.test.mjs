// KAI-105: the Kimi binding hands the transcript driver the Kimi home and selects the 2.8 entry.
// A fake binary prints the version, so no real Kimi runs.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { KIMI_CONTEXT_MARKER, KIMI_KEPT_CONTEXT_NOTICE, KIMI_NO_CONTEXT_NOTICE } from "@kairos/providers";
import { kimiBinding } from "../dist/launch/kimi.js";

function fakeKimi(version) {
  const dir = mkdtempSync(join(tmpdir(), "fake-kimi-"));
  const bin = join(dir, "kimi");
  writeFileSync(bin, `#!/bin/sh\necho ${version}\n`);
  chmodSync(bin, 0o755);
  return { bin, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const input = (bin) => ({ session_id: "0193a0c0-0000-7000-8000-0000000000aa", runtime_epoch: 1, cwd: "/tmp", options: { binary: bin } });

test("prepare names the Kimi home: KIMI_CODE_HOME when set, else ~/.kimi-code", async (t) => {
  const { bin, done } = fakeKimi("2.8.1");
  t.after(done);
  const env = { PATH: "/usr/bin:/bin", HOME: "/Users/someone" };
  const plain = await kimiBinding({ env }).prepare(input(bin));
  assert.equal(plain.provider_home, "/Users/someone/.kimi-code");
  assert.equal(plain.version, "2.8.1");
  assert.equal(plain.entry.version_range, ">=2.8.1 <2.9.0");
  assert.ok(plain.entry && kimiBinding({ env }).adapter.transcriptSource(plain.entry), "2.8.1 launches read the wire log");
  const custom = await kimiBinding({ env: { ...env, KIMI_CODE_HOME: "/Volumes/k/kimi" } }).prepare(input(bin));
  assert.equal(custom.provider_home, "/Volumes/k/kimi");
});

test("an unreviewed Kimi version gets no transcript source (manifest rule 2)", async (t) => {
  const { bin, done } = fakeKimi("2.11.0");
  t.after(done);
  const prepared = await kimiBinding({ env: { PATH: "/usr/bin:/bin", HOME: "/Users/someone" } }).prepare(input(bin));
  assert.equal(prepared.entry.adapter, "generic-pty");
  assert.equal(kimiBinding({ env: {} }).adapter.transcriptSource(prepared.entry), null);
});

test("KAI-242: an effort Kimi's own config lists launches; any other is refused", async (t) => {
  const { bin, done } = fakeKimi("2.8.1");
  const home = mkdtempSync(join(tmpdir(), "kimi-home-"));
  t.after(() => { done(); rmSync(home, { recursive: true, force: true }); });
  writeFileSync(join(home, "config.toml"), '[models."kimi-code/k4"]\nsupport_efforts = [ "low", "medium" ]\n');
  const prepare = (effort) => { const i = input(bin); return kimiBinding({ env: { PATH: "/usr/bin:/bin", KIMI_CODE_HOME: home } }).prepare({ ...i, options: { ...i.options, effort } }); };
  for (const effort of ["medium", "max"]) assert.deepEqual((await prepare(effort)).env.KIMI_MODEL_THINKING_EFFORT, { literal: effort });
  await assert.rejects(prepare("hyper"), /must be one of low, high, max, medium/);
});

test("KAI-219: a resume reads whether the conversation's saved system prompt holds the Kairos context", async (t) => {
  const { bin, done } = fakeKimi("2.12.0");
  const home = mkdtempSync(join(tmpdir(), "kimi-home-"));
  t.after(() => { done(); rmSync(home, { recursive: true, force: true }); });
  const session = (n, records) => {
    const id = `session_5faeebce-a084-425c-97f2-7c04b99e988${n}`;
    const main = join(home, "sessions", "wd_repo_0123456789ab", id, "agents", "main");
    mkdirSync(main, { recursive: true });
    writeFileSync(join(main, "wire.jsonl"), ['{"type":"metadata","protocol_version":"1.5","created_at":1}', ...records.map((r) => (typeof r === "string" ? r : JSON.stringify(r)))].join("\n"));
    return id;
  };
  mkdirSync(join(home, "sessions", "wd_other_0123456789ab"), { recursive: true });
  const bind = (systemPrompt, agentId = "main") => ({ type: "profile.bind", agentId, systemPrompt });
  const held = session("1", [bind(`KIMI\n\n${KIMI_CONTEXT_MARKER}\nTask KAI-1.`)]);
  const plain = session("2", [bind("KIMI"), { type: "turn.prompt", agentId: "main", input: KIMI_CONTEXT_MARKER }]);
  const rebound = session("3", [bind(KIMI_CONTEXT_MARKER), bind("KIMI")]);
  const damaged = session("4", ['{"type":"profile.bind", cut']);
  const absent = "session_5faeebce-a084-425c-97f2-7c04b99e9889";
  const binding = kimiBinding({ env: { PATH: "/usr/bin:/bin", KIMI_CODE_HOME: home } });
  for (const [id, saved] of [[held, true], [plain, false], [rebound, false], [damaged, false], [absent, false], ["../escape", false]]) {
    const prepared = await binding.prepare({ ...input(bin), provider_session_id: id });
    assert.equal(prepared.request.kimi_context_saved, saved, id);
    if (id === "../escape") continue;
    const spec = binding.adapter.resumeSpec({ ...input(bin), ...prepared.request, provider_session_id: id, context: { text: "Task KAI-1.", path: "/r/kairos-context.md" }, runtime_dir: "/r" }, prepared.entry);
    assert.deepEqual(spec.notices, [saved ? KIMI_KEPT_CONTEXT_NOTICE : KIMI_NO_CONTEXT_NOTICE], id);
  }
  assert.ok(!("kimi_context_saved" in (await binding.prepare(input(bin))).request), "a new launch reads no session");
});
