import assert from "node:assert/strict";
import { test } from "node:test";
import { providerCreateBody, USAGE } from "@kairos/cli";
import { ARGV_PROMPT_PROVIDERS, launchBody, promptArgs, SCHEDULED_LAUNCH_PROVIDERS } from "@kairos/domain/schedule";

const input = { task: "t", agent: null, provider: "antigravity", argv: ["--model", "gemini-4-neon"], cols: 160, rows: 50, prompt: "-synthetic", role: "orchestrator" };
test("the CLI and the scheduler send Antigravity the same first prompt, role, argv and permission mode", () => {
  const cli = providerCreateBody({ ...input, permissions: "auto" });
  assert.deepEqual(cli.provider_options, { argv: input.argv, start_args: ["-i", "-synthetic"], role: "orchestrator", permissions: "auto" });
  assert.equal(providerCreateBody({ ...input, binary: "/opt/homebrew/bin/agy" }).provider_options.binary, "/opt/homebrew/bin/agy");
  assert.throws(() => providerCreateBody({ ...input, binary: "agy" }), /absolute/);
  assert.throws(() => providerCreateBody({ ...input, codexHome: "/tmp/codex" }), /codex/);
  assert.throws(() => providerCreateBody({ ...input, permissions: "dontAsk" }), /ask, acceptEdits, plan, auto, bypass/);
  const scheduled = launchBody({ command_id: "c", task_id: "t", provider: "antigravity", provider_options: { argv: input.argv, role: "orchestrator", permissions: "auto" }, prompt: input.prompt, title: "synthetic" });
  assert.deepEqual(scheduled.provider_options, cli.provider_options);
  assert.ok(SCHEDULED_LAUNCH_PROVIDERS.includes("antigravity") && ARGV_PROMPT_PROVIDERS.includes("antigravity"));
  assert.deepEqual(promptArgs("-synthetic", "antigravity"), ["-i", "-synthetic"]);
  assert.match(USAGE, /claude\|copilot\|gemini\|antigravity/);
});
