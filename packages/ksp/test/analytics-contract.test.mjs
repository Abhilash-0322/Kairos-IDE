import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ksp } from "@kairos/ksp";

const registry = ksp.kspRegistry();
function modifiedRegistry(t, change) {
  const dir = mkdtempSync(join(tmpdir(), "ksp-analytics-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(ksp.KSP_SCHEMA_DIR, dir, { recursive: true });
  const file = join(dir, "messages.json");
  const messages = JSON.parse(readFileSync(file, "utf8"));
  change(messages.messages, dir);
  writeFileSync(file, JSON.stringify(messages));
  return () => new ksp.KspRegistry(dir);
}

test("analytics rows keep exact classes, human roles, report-token grant and non-core status", () => {
  for (const [type, cls, roles, tokens] of [
    ["usage.record", "Telemetry", ["desktop", "cli", "hook"], ["report"]],
    ["usage.query", "Query", ["desktop", "cli"], []],
    ["usage.sessions", "Query", ["desktop", "cli"], []],
    ["status.feedback", "Control", ["desktop", "cli"], []],
  ]) {
    const row = registry.lookup(type);
    assert.equal(row.kind, "req");
    assert.equal(row.class, cls);
    assert.deepEqual(row.roles, roles);
    assert.deepEqual(row.hook_tokens, tokens);
    assert.equal(row.core, false);
    assert.equal(row.capability, null);
  }
});

test("Control cannot become a domain mutation receipt bypass or acquire extra grants", (t) => {
  const changes = [
    (rows) => { rows.find((r) => r.type === "project.create").class = "Control"; },
    (rows) => { rows.find((r) => r.type === "status.feedback").class = "Query"; },
    (rows) => { rows.find((r) => r.type === "status.feedback").roles.push("hook"); },
    (rows) => { rows.find((r) => r.type === "status.feedback").hook_tokens.push("report"); },
    (rows) => { rows.find((r) => r.type === "status.feedback").core = true; },
    (rows) => { rows.find((r) => r.type === "status.feedback").kind = "evt"; },
    (rows) => { rows.find((r) => r.type === "status.feedback").request = "identity.schema.json#/$defs/project.create.request"; },
    (rows) => { rows.push({ ...rows.find((r) => r.type === "status.feedback") }); },
  ];
  for (const change of changes) assert.throws(modifiedRegistry(t, change), /Control/);
});

test("Control request and response cannot gain known command or audit-result fields", (t) => {
  for (const [direction, field] of [["request", "command_id"], ["response", "receipt"], ["response", "feedback_id"], ["response", "observation_cursor"]]) {
    const build = modifiedRegistry(t, (_rows, dir) => {
      const file = join(dir, "analytics.schema.json");
      const schema = JSON.parse(readFileSync(file, "utf8"));
      schema.$defs[`status.feedback.${direction}`].properties = { [field]: { type: "string" } };
      writeFileSync(file, JSON.stringify(schema));
    });
    assert.throws(build, /Control bodies/);
  }
});

const aggregate = {
  key: { provider: "codex" }, estimated_input_tokens: 2, estimate_method: "chars/4",
  reported_input_tokens: null, reported_output_tokens: null, reported_total_tokens: null,
  cached_input_tokens: null, runs: 1, estimated_only_runs: 1,
};
test("every usage aggregate row carries the normative chars/4 label", () => {
  const body = { rows: [aggregate, { ...aggregate, key: { provider: "claude" } }], data_quality: [] };
  assert.equal(registry.validateBody("usage.query", "response", body), null);
  const missing = structuredClone(body);
  delete missing.rows[1].estimate_method;
  const violation = registry.validateBody("usage.query", "response", missing);
  assert.equal(violation.pointer, "/rows/1/estimate_method");
  assert.equal(violation.keyword, "required");
  const wrong = structuredClone(body);
  wrong.rows[1].estimate_method = "provider";
  assert.equal(registry.validateBody("usage.query", "response", wrong).keyword, "const");
  assert.equal(registry.validateBody("usage.query", "response", { ...body, future: 1, rows: body.rows.map((row) => ({ ...row, future: true })) }), null);
});


test("feedback reuses the canonical identity StatusView without a second generated authority", () => {
  const mark = registry.schemas.node("analytics.schema.json#/$defs/StatusMarkInput").node;
  assert.equal(mark.properties.shown.$ref, "identity.schema.json#/$defs/StatusView");
  assert.equal(registry.schemas.defNames("analytics.schema.json").includes("StatusView"), false);
  assert.equal(registry.schemas.has(mark.properties.shown.$ref), true);
});

test("KAI-127: usage.query groups by source and component, and filters by source", () => {
  const input = registry.schemas.node("analytics.schema.json#/$defs/UsageQueryInput").node;
  assert.deepEqual(input.properties.group_by.items.enum, ["task", "project", "provider", "model", "day", "source", "component"]);
  assert.deepEqual(Object.keys(input.properties.filter.anyOf[0].properties), ["task_id", "project_id", "provider", "model", "source", "component"]);
  const row = { ...aggregate, key: { source: "transcript", component: "provider_turn", day: "2026-11-30" } };
  assert.equal(registry.validateBody("usage.query", "response", { rows: [row, { ...row, key: { source: "none", component: "none" } }], data_quality: [] }), null);
  assert.equal(registry.validateBody("usage.query", "response", { rows: [{ ...row, key: { session: "x" } }], data_quality: [] }).keyword, "propertyNames");
});

const sessionRow = {
  agent_id: "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2b", task_id: "0193a1b2-c3d4-7e5f-8a6b-7c8d9e0f1a2c", task_key: "KAI-127", title: "Analytics backend",
  provider: "claude", provider_session_id: "0b0e2c58-6c1e-4f7e-9a51-2f5f6b1d7a01", turns: 3, first_context_tokens: 24200, peak_context_tokens: 31000, context_window: 200000,
  totals: { uncached_input: 20, cache_read: 61700, cache_write: 3200, output: 240 },
  days: { "2026-11-29": { turns: 2, uncached_input: 12, cache_read: 40000, cache_write: 3200, output: 160 } },
};

test("KAI-127: usage.sessions is a read-only Query for desktop and cli, never remote, never core", () => {
  const row = registry.lookup("usage.sessions");
  assert.equal(row.group, "Analytics");
  assert.equal(row.remote_access, null);
  assert.equal(row.since_minor, 0);
  // The request admits any object; the adapter projects from, to, time_zone for the strict normalizer.
  assert.equal(registry.validateBody("usage.sessions", "request", { from: "x", to: true, time_zone: 5, zz: 1 }), null);
  assert.equal(registry.validateBody("usage.sessions", "request", []).keyword, "type");
  const input = registry.schemas.node("analytics.schema.json#/$defs/UsageSessionsInput").node;
  assert.deepEqual(Object.keys(input.properties), ["from", "to", "time_zone", "cursor", "limit"]);
  assert.deepEqual(input.required, ["from", "to"]);
});

test("KAI-127: a usage.sessions row carries counts, IDs and labels only, with redundant fields optional", () => {
  const body = (rows) => ({ sessions: rows, files_read: 2, files_skipped: 0, bytes_read: 512, data_quality: [] });
  assert.equal(registry.validateBody("usage.sessions", "response", body([sessionRow, { ...sessionRow, task_id: null, task_key: null, title: null, provider: "codex", days: {} }])), null);
  const compact = structuredClone(sessionRow);
  delete compact.task_id;
  delete compact.totals;
  assert.equal(registry.validateBody("usage.sessions", "response", { ...body([compact]), next_cursor: "100" }), null);
  // Additive fields stay readable by older clients.
  assert.equal(registry.validateBody("usage.sessions", "response", { ...body([{ ...sessionRow, future: 1 }]), future: true }), null);
  const row = registry.schemas.node("analytics.schema.json#/$defs/UsageSessionRow").node;
  assert.deepEqual([...row.required].sort(), Object.keys(compact).sort());
  for (const field of row.required) {
    const missing = structuredClone(sessionRow);
    delete missing[field];
    const violation = registry.validateBody("usage.sessions", "response", body([missing]));
    assert.equal(violation?.keyword, "required", field);
    assert.equal(violation.pointer, `/sessions/0/${field}`);
  }
  assert.equal(registry.validateBody("usage.sessions", "response", body([{ ...sessionRow, days: { unknown: sessionRow.days["2026-11-29"] } }])).keyword, "propertyNames");
  assert.equal(registry.validateBody("usage.sessions", "response", body([{ ...sessionRow, totals: { ...sessionRow.totals, output: -1 } }])).keyword, "minimum");
  assert.equal(registry.validateBody("usage.sessions", "response", body([{ ...sessionRow, provider: "kimi" }])).keyword, "enum");
});
