// Provider defaults must pass the real KSP request/response schema as well as settings storage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";
import { uuidv7 } from "@kairos/storage";
import { startDaemon } from "../dist/daemon.js";
import { client, socketPath, tempSupport } from "./helpers.mjs";

test("provider permission defaults round-trip through strict KSP and reject another provider's modes", async (t) => {
  const support = tempSupport(t);
  const daemon = await startDaemon({ support, supportOverridden: true, version: "test", strictKsp: true, testNoContextWatch: true, testNoDialogs: true, echo: () => {}, testReports: { timers: false, resultsRoot: null } });
  let desktop;
  let loose;
  try {
    const token = client.readToken(support);
    (await client.waitForReady(socketPath(support), token)).client.close();
    desktop = await ksp.KspClient.connect(socketPath(support), { strict: true });
    assert.equal((await desktop.hello({ token, role: "desktop", capabilities: [] })).ok, true);
    const expected = { "permissions.claude": "ask", "permissions.codex": "ask", "permissions.kimi": "ask" };
    for (const [provider, modes] of Object.entries({
      claude: ["ask", "acceptEdits", "plan", "auto", "dontAsk", "bypass"],
      codex: ["ask", "auto", "bypass"],
      kimi: ["ask", "auto", "bypass"],
    })) {
      for (const mode of modes) {
        const key = `permissions.${provider}`;
        const updated = await desktop.request("settings.update", { command_id: uuidv7(), changes: { [key]: mode } });
        assert.equal(updated.ok, true, `${provider}/${mode}: ${JSON.stringify(updated.error)}`);
        assert.equal(updated.body.settings[key], mode);
        expected[key] = mode;
        const read = await desktop.request("settings.get", {});
        assert.equal(read.ok, true);
        for (const [setting, value] of Object.entries(expected)) assert.equal(read.body.settings[setting], value);
      }
    }
    loose = await ksp.KspClient.connect(socketPath(support), { strict: false });
    await loose.hello({ token, role: "desktop", capabilities: [] });
    for (const provider of ["codex", "kimi"]) {
      for (const mode of ["acceptEdits", "plan", "dontAsk"]) {
        const refused = await loose.request("settings.update", { command_id: uuidv7(), changes: { [`permissions.${provider}`]: mode } });
        assert.equal(refused.ok, false);
        assert.equal(refused.error.code, "E_SCHEMA");
      }
    }
    const reset = await desktop.request("settings.update", { command_id: uuidv7(), changes: Object.fromEntries(Object.keys(expected).map((key) => [key, null])) });
    assert.equal(reset.ok, true);
    for (const key of Object.keys(expected)) assert.equal(reset.body.settings[key], "ask");
  } finally {
    desktop?.close();
    loose?.close();
    daemon.stop();
    await daemon.stopped;
  }
});
