// The gate logic the packaging drills apply, checked on fixed inputs so a
// drill cannot pass by a bug in its own arithmetic.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BUDGET_MS, evaluate } from "../../packaging/cold-start.mjs";
import { checkBaseline, EXPECTED_CSP, EXPECTED_PERMISSIONS, RECORDED_PROTOTYPE_FROZEN } from "../../packaging/probe-launch.mjs";
import { LIMIT_BYTES } from "../../packaging/size-breakdown.mjs";

const run = (launch, spawn = launch) => ({ timing: { launchToReadyToShowMs: launch, spawnToReadyToShowMs: spawn } });

test("cold start uses the slower clock, the first run, and the worst later run", () => {
  assert.equal(BUDGET_MS, 3000);
  assert.deepEqual(evaluate([run(900), run(400), run(700, 1200)]).worstLaterMs, 1200);
  assert.equal(evaluate([run(2999), run(100)]).pass, true);
  assert.equal(evaluate([run(3000), run(100)]).pass, false, "the first launch after reboot alone can fail the gate");
  assert.equal(evaluate([run(100), run(100), run(100, 3001)]).pass, false, "one slow later run fails it");
  assert.equal(evaluate([run(100), run(null, null)]).pass, false, "a run with no window_ready mark fails it");
});

test("the installer limit is 300 MiB exactly", () => {
  assert.equal(LIMIT_BYTES, 300 * 1024 * 1024);
});

// A passing Tauri probe report (package_probe.rs), M13 section 9.1 with its
// recorded exception style-src 'unsafe-inline' (KAI-075, 2026-11-23) and
// freezePrototype true (D1's exception closed by KAI-082's patched xterm,
// d0366e8; M13 9.1 and M13-C10).
const good = {
  app: { packaged: true, debugAssertions: false },
  security: {
    webview: {
      cspBlocksEval: true,
      nodeGlobalsAbsent: true,
      tauriGlobalAbsent: true,
      prototypeFrozen: true,
      ungrantedPlugin: { updaterCheck: { denied: true }, fsRead: { denied: true }, shellOpen: { denied: true } },
      rust: { csp: EXPECTED_CSP, permissions: [...EXPECTED_PERMISSIONS], webviewPlugins: [], devtools: false, sandboxDisabled: false },
    },
    otherWebview: { denied: true },
    navigation: { refused: true },
  },
};
const bundle = { appEntitlements: null };

test("the Tauri webview baseline passes only when every setting and observation holds", () => {
  assert.ok(Object.values(checkBaseline(good, bundle)).every(Boolean));
  const flip = (mutate, facts = bundle) => {
    const copy = structuredClone(good);
    mutate(copy);
    return Object.entries(checkBaseline(copy, facts)).filter(([, ok]) => !ok).map(([name]) => name);
  };
  const csp = (edit) => (r) => (r.security.webview.rust.csp = edit(EXPECTED_CSP));
  assert.deepEqual(flip(csp((c) => c.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"))), ["cspIsTheM13Policy", "scriptSrcSelfOnly", "unsafeInlineOnlyInStyleSrc"]);
  assert.deepEqual(flip(csp((c) => c.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"))), ["cspIsTheM13Policy", "scriptSrcSelfOnly", "noUnsafeEvalAnywhere"]);
  assert.deepEqual(flip(csp((c) => c.replace("style-src 'self' 'unsafe-inline'", "style-src 'self'"))), ["cspIsTheM13Policy", "unsafeInlineOnlyInStyleSrc"], "the recorded style-src exception is part of the policy");
  assert.deepEqual(flip((r) => (r.security.webview.prototypeFrozen = false)), ["prototypeFreezeAsRecorded"], "an unfrozen Object.prototype breaks the recorded baseline; a change must update the record");
  assert.deepEqual(flip((r) => (r.security.webview.cspBlocksEval = false)), ["cspBlocksEval"]);
  assert.deepEqual(flip((r) => (r.security.webview.tauriGlobalAbsent = false)), ["tauriGlobalAbsent"]);
  assert.deepEqual(flip((r) => r.security.webview.rust.permissions.push("core:default")), ["onlyKairosPermissions"]);
  assert.deepEqual(flip((r) => r.security.webview.rust.webviewPlugins.push("updater")), ["noWebviewPlugins"]);
  assert.deepEqual(flip((r) => (r.security.webview.ungrantedPlugin.fsRead.denied = false)), ["ungrantedPluginCommandsDenied"]);
  assert.deepEqual(flip((r) => (r.security.otherWebview.denied = false)), ["otherWebviewDenied"]);
  assert.deepEqual(flip((r) => (r.security.navigation.refused = false)), ["navigationOffOriginRefused"]);
  assert.deepEqual(flip((r) => (r.app.debugAssertions = true)), ["releaseBuild"]);
  assert.deepEqual(flip((r) => (r.security.webview.rust.devtools = true)), ["devtoolsOff"]);
  assert.deepEqual(flip((r) => (r.security.webview.rust.sandboxDisabled = true)), ["sandboxSwitchAbsent"]);
  assert.deepEqual(flip(() => {}, { appEntitlements: "<plist><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>" }), ["appHasNoEntitlements"]);
});

test("the probe's expected CSP is the one tauri.conf.json ships", () => {
  const config = JSON.parse(readFileSync(new URL("../../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(config.app.security.csp, EXPECTED_CSP);
  assert.equal(config.app.security.freezePrototype, RECORDED_PROTOTYPE_FROZEN);
});
