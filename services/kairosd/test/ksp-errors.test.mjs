// M4-C10 (every error is real), for codes built at or before outline 1.1.
// Every KSP error kairosd sends in these tests also passes the strict send
// check: its code is in the M4 section 9 table and its retryable equals the
// table's (services/kairosd/src/ksp/server.ts, KAIROS_KSP_STRICT=1).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ksp } from "@kairos/ksp";
import { socketPath, startReady, tempSupport } from "./helpers.mjs";

// Relayed M2 host codes kairosd passes through unchanged and no 1.1 test can reach without a
// host fault or a 64-session load. Each is produced by the pty/v1 conformance suite at the host;
// M4-C10 stays PARTIAL until a KSP-level test produces it (outline 1.10 and 2.1 fault injection).
// E_LIMIT_SESSIONS left this list with KAI-166: kairosd's own room check sends it over KSP
// (launch-gates.test.mjs G-KAI-166, a scripted host stating max_sessions 1).
const OPEN = {
  E_SEQ_EXPIRED: "an attach from a position that left the host ring",
  E_DRAINING: "an approved host drain (M1 section 6.3)",
};

const testDirs = [fileURLToPath(new URL(".", import.meta.url)), fileURLToPath(new URL("../../../packages/ksp/test/", import.meta.url))];
const sources = testDirs.flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith(".mjs")).map((f) => readFileSync(`${dir}${f}`, "utf8"))).join("\n");

test("M4-C10: every M4 section 9.1, M1, and relayed M2 code built by outline 1.1 is asserted by a named test, except the listed open ones", () => {
  const due = Object.entries(ksp.ERROR_CODES).filter(([, row]) => row.from === "0" || row.from === "1.1").map(([code]) => code);
  // A code counts when a test source names it as a quoted string, which in these files is always an assertion's expected value.
  const missing = due.filter((code) => !sources.includes(`"${code}"`));
  assert.deepEqual(missing.sort(), Object.keys(OPEN).sort(), "the open list is exactly the codes no test produces; it can never grow silently");
  assert.ok(due.length >= 30, `${due.length} codes due at 1.1`);
});

test("M4-C10: kspError takes retryable from the table, and an unknown code is refused at its source", () => {
  for (const [code, row] of Object.entries(ksp.ERROR_CODES)) {
    if (row.retryable === "per-occurrence") continue;
    assert.equal(ksp.kspError(code, "m").retryable, row.retryable, code);
  }
  assert.throws(() => ksp.kspError("E_MADE_UP", "m"), /not a KSP error code/);
});

test("M4-C10: session.resume answers E_RESUME_NOT_AVAILABLE and an unknown session's attach answers E_SESSION_UNKNOWN", { timeout: 60_000 }, async (t) => {
  const support = tempSupport(t);
  const { token } = await startReady(t, support);
  const c = await ksp.KspClient.connect(socketPath(support), { strict: true });
  await c.hello({ token, role: "desktop", capabilities: ["terminal.stream"] });
  const resume = await c.request("session.resume", { command_id: "r-1", session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195" });
  assert.equal(resume.error.code, "E_RESUME_NOT_AVAILABLE");
  assert.equal(resume.error.retryable, false);
  const attach = await c.request("session.attach", { session_id: "0193a6f0-7c1e-7d2a-9b3c-4d5e6f708195", runtime_epoch: 1, after_seq: null, view_id: "v" });
  assert.equal(attach.error.code, "E_SESSION_UNKNOWN");
  assert.equal(attach.error.retryable, false);
  assert.deepEqual(c.violations, []);
});

test("M4-C10 exception AP-K33-1 is keyed to its cause: E_HOST_LOST is non-retryable only with details.host_error E_AUTH", async () => {
  const kairosd = await import(new URL("../dist/index.js", import.meta.url).href);
  const traces = [];
  const server = new kairosd.KspServer({
    registry: ksp.kspRegistry(),
    handlers: new kairosd.HandlerRegistry(),
    kspToken: "x",
    daemonEpoch: 1,
    daemonState: () => "ready",
    hostLink: () => "absent",
    runtimeToken: () => null,
    onInput: () => {},
    onEvent: () => {},
    onClose: () => {},
    trace: (event, fields) => traces.push({ event, ...fields }),
    strictSends: true,
  });
  const send = (error) => server.checkedSend({ v: 1, kind: "res", id: "1", type: "session.create", ok: false, error });
  const authRefusal = { code: "E_HOST_LOST", message: "m", retryable: false, details: { host_error: "E_AUTH" } };
  assert.deepEqual(send(authRefusal).error, authRefusal, "the documented cause passes with retryable false");
  assert.equal(send({ code: "E_HOST_LOST", message: "m", retryable: true }).error.code, "E_HOST_LOST", "the table value passes");
  assert.equal(send({ code: "E_HOST_LOST", message: "m", retryable: true, details: { host_error: "E_FENCED" } }).error.code, "E_HOST_LOST", "another host cause keeps the table value");
  assert.equal(send({ code: "E_HOST_LOST", message: "m", retryable: false }).error.code, "E_INTERNAL", "false without the cause is refused");
  assert.equal(send({ code: "E_HOST_LOST", message: "m", retryable: false, details: { host_error: "E_FENCED" } }).error.code, "E_INTERNAL", "false with another cause is refused");
  assert.equal(send({ ...authRefusal, retryable: true }).error.code, "E_INTERNAL", "true with the auth cause is refused");
  assert.equal(send({ code: "E_NOT_READY", message: "m", retryable: false }).error.code, "E_INTERNAL", "every other code stays strict");
  assert.equal(send({ code: "E_NOT_READY", message: "m", retryable: false, details: { host_error: "E_AUTH" } }).error.code, "E_INTERNAL", "the exception belongs to E_HOST_LOST only");
  assert.equal(send({ code: "E_MADE_UP", message: "m", retryable: false }).error.code, "E_INTERNAL", "an unknown code is refused");
  assert.equal(traces.filter((t) => t.event === "ksp.send.invalid").length, 6, "each refused send is traced");
  assert.deepEqual(Object.keys(ksp.RETRYABLE_EXCEPTIONS), ["E_HOST_LOST"], "one documented exception, no more");
});
