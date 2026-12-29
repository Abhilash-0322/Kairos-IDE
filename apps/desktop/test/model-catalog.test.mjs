// KAI-242: the model menus follow each provider CLI's own list (models.list), and keep the built-in one without it.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MODEL_CHOICES, effortChoices, modelChoices, profilePlan, relaunchFlags, rememberChoices, validChoices } from "../dist/renderer/launch-options.js";
import { CATALOG_MIN_GAP_MS, liveModels, parseModelCatalog, refreshModelCatalog, setLiveModels } from "../dist/renderer/model-catalog.js";
import { modelLabel } from "../dist/renderer/queue/agent-labels.js";
import { qchatModelChoices } from "../dist/renderer/qchat/QChatPanel.js";
import { coreModelChoices } from "../dist/renderer/settings/harness-core-agents.js";
import { LaunchButton } from "../dist/renderer/Sidebar.js";
import { FakeBridge, taskView } from "./fake-bridge.mjs";

const row = (provider, ...models) => ({ provider, models: models.map(([model, label, ...efforts]) => ({ model, label, efforts })), observed_at: "2026-12-16T23:00:00.000Z", stale: false });
const BODY = { providers: [row("codex", ["gpt-7-nova", "GPT-7 Nova", "low", "medium", "hyper"], ["gpt-6.1-terra", "GPT-6.1 Terra", "low", "medium"]), row("copilot", ["gpt-7-nova", "GPT-7 Nova"])] };
afterEach(() => setLiveModels(null));

test("a model only the CLI knows is offered, labelled, and launched with its own effort", async () => {
  const bridge = new FakeBridge();
  bridge.handlers.set("models.list", () => BODY);
  await refreshModelCatalog(bridge);
  assert.deepEqual(modelChoices("codex").map((c) => c.model), ["gpt-7-nova", "gpt-6.1-terra"]);
  assert.equal(modelChoices("claude"), MODEL_CHOICES.claude, "a provider without a list keeps the built-in one");
  assert.deepEqual(effortChoices("codex", "gpt-7-nova"), ["low", "medium", "hyper"]);
  assert.deepEqual(profilePlan("codex", { model: "gpt-7-nova", effort: "hyper", includePrompt: false }, "").options.argv, ["-m", "gpt-7-nova", "-c", 'model_reasoning_effort="hyper"']);
  assert.equal(modelLabel("codex", "gpt-7-nova"), "GPT-7 Nova");
  assert.equal(modelLabel("codex", "gpt-5.6-sol"), "GPT-5.6 Sol", "an agent on a model the CLI dropped keeps its label");
  assert.equal(qchatModelChoices("codex", null)[0].label, "GPT-7 Nova");
  assert.deepEqual(coreModelChoices("copilot", []).map((c) => c.model), ["gpt-7-nova"]);
  const html = renderToStaticMarkup(createElement(LaunchButton, { bridge: new FakeBridge(), task: taskView({ task_id: "t1" }), onLaunched: () => {} }));
  assert.match(html, /<option value="gpt-7-nova">GPT-7 Nova<\/option>/);
});

test("OpenCode uses the CLI catalog for new models and retains its built-in fallback", async () => {
  assert.equal(modelChoices("opencode"), MODEL_CHOICES.opencode);
  const bridge = new FakeBridge();
  bridge.handlers.set("models.list", () => ({
    providers: [row("opencode", ["example/new-model", "New Model"], ["openrouter/openai/new-model", "Router Model"])],
  }));
  await refreshModelCatalog(bridge);
  assert.deepEqual(modelChoices("opencode").map((c) => c.model), ["example/new-model", "openrouter/openai/new-model"]);
  assert.deepEqual(profilePlan("opencode", { model: "example/new-model", includePrompt: false }, "").options.argv, ["--model", "example/new-model"]);
  assert.deepEqual(effortChoices("opencode", "example/new-model"), [], "OpenCode does not expose qualified effort flags");
});

test("a picked or start model the CLI no longer lists becomes one it does", () => {
  setLiveModels(parseModelCatalog(BODY));
  assert.equal(validChoices("codex", { model: "gpt-5.6-sol" }).model, "gpt-6.1-terra");
  setLiveModels(parseModelCatalog({ providers: [row("codex", ["gpt-8", "GPT-8", "low"])] }));
  assert.deepEqual(profilePlan("codex", { model: "gpt-6.1-terra", effort: "medium", includePrompt: false }, "").options.argv, ["-m", "gpt-8", "-c", 'model_reasoning_effort="low"']);
});

test("an older kairosd, an empty answer, or a malformed one leaves the menus as they were", async () => {
  await refreshModelCatalog(new FakeBridge());
  for (const body of [null, {}, { providers: [] }, { providers: "x" }, { providers: [null, { provider: "codex" }, { provider: "codex", models: [{ model: 5 }, null] }] }]) {
    const bridge = new FakeBridge();
    bridge.handlers.set("models.list", () => body);
    await refreshModelCatalog(bridge);
    assert.equal(modelChoices("codex"), MODEL_CHOICES.codex, JSON.stringify(body));
  }
});

test("a burst of focus events asks once, and the lists are kept on this device", async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } };
  try {
    const bridge = new FakeBridge();
    bridge.handlers.set("models.list", () => BODY);
    await Promise.all([refreshModelCatalog(bridge, 100_000), refreshModelCatalog(bridge, 100_001)]);
    await refreshModelCatalog(bridge, 100_000 + CATALOG_MIN_GAP_MS - 1);
    assert.equal(bridge.calls.length, 1);
    await refreshModelCatalog(bridge, 100_000 + CATALOG_MIN_GAP_MS);
    assert.equal(bridge.calls.length, 2);
    setLiveModels(null);
    assert.equal(liveModels().codex[0].model, "gpt-7-nova", "a new window starts from the last answer");
  } finally { delete globalThis.localStorage; }
});

test("Relaunch keeps the remembered model when the CLI stops listing it; an unread CLI keeps its saved list", async () => {
  const store = new Map();
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => { store.set(k, v); } };
  try {
    rememberChoices("codex", { model: "gpt-5.6-sol", effort: "high", includePrompt: true });
    setLiveModels(parseModelCatalog(BODY));
    assert.deepEqual(relaunchFlags("codex"), ["-m", "gpt-5.6-sol", "-c", 'model_reasoning_effort="high"']);
    store.set("kairos.launch.codex.choices", JSON.stringify({ model: "", effort: "" }));
    assert.deepEqual(relaunchFlags("codex"), ["-m", "gpt-6.1-terra", "-c", 'model_reasoning_effort="medium"'], "a blank one still becomes the start model (KAI-184)");
    const bridge = new FakeBridge();
    bridge.handlers.set("models.list", () => ({ providers: [row("claude", ["claude-next", "Next"])], unread: ["codex"] }));
    await refreshModelCatalog(bridge);
    assert.deepEqual([modelChoices("codex")[0].model, modelChoices("claude")[0].model, modelChoices("copilot") === MODEL_CHOICES.copilot], ["gpt-7-nova", "claude-next", true]);
  } finally { delete globalThis.localStorage; }
});
