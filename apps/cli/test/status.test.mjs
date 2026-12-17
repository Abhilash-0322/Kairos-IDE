// The CLI wrapper delegates resolved status to the domain formatter and
// retains the coarse legacy fallback. Every CLI caller goes through it.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { formatStatus } from "@kairos/cli";

const SRC = new URL("../src/", import.meta.url);

test("formatStatus renders state, source, and age, and never guesses an age it lacks", () => {
  assert.equal(formatStatus({ state: "running" }, 0), "running · kairosd · age unknown");
  assert.equal(formatStatus({ state: "exited", exit: { reason: "exited", exit_code: 2, signal: null } }, 0), "exited · kairosd · age unknown · exited, exit 2");
  assert.equal(formatStatus({ state: "failed", exit: { reason: "killed", exit_code: null, signal: "SIGKILL" } }, 0), "failed · kairosd · age unknown · killed, signal SIGKILL");
  assert.equal(formatStatus({ state: "orphaned", exit: null }, 0), "orphaned · kairosd · age unknown");
});

test("source scan: status.ts is the CLI's only status formatter, and every caller imports it", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
  const definers = files.filter((f) => /function\s+format\w*Status|formatStatus\s*=/.test(readFileSync(new URL(f, SRC), "utf8")));
  assert.deepEqual(definers, ["status.ts"]);
  const wrapper = readFileSync(new URL("status.ts", SRC), "utf8");
  assert.match(wrapper, /import \{ formatStatus as sharedFormatStatus,.*\} from "@kairos\/domain"/);
  // KAI-127: the agent's attention records ride along, so a finished turn reads as the app shows it.
  assert.match(wrapper, /return sharedFormatStatus\(resolved\.status, now, resolved\.completion, resolved\.records\)/);
  const callers = files.filter((f) => f !== "status.ts" && f !== "index.ts" && /formatStatus\(/.test(readFileSync(new URL(f, SRC), "utf8")));
  for (const f of callers) assert.match(readFileSync(new URL(f, SRC), "utf8"), /import \{[^}]*\bformatStatus\b[^}]*\} from "\.\/status\.js"/, f);
  assert.ok(callers.length > 0);
});
