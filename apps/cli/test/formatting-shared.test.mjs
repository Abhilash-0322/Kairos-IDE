// Actual CLI rendering over the shared domain presentation helpers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeError, formatStatus } from "@kairos/cli";

test("CLI coarse host fallback preserves its exact legacy output without guessing resolved activity or age", () => {
  const cases = [
    [{ state: "running" }, "running · kairosd · age unknown"],
    [{ state: "orphaned", exit: null }, "orphaned · kairosd · age unknown"],
    [{ state: "exited", exit: { reason: "exited", exit_code: 0 } }, "exited · kairosd · age unknown · exited, exit 0"],
    [{ state: "failed", exit: { reason: "killed", exit_code: 2, signal: "SIGKILL" } }, "failed · kairosd · age unknown · killed, signal SIGKILL"],
    [{ state: "exited", exit: {} }, "exited · kairosd · age unknown · exit code unknown"],
  ];
  for (const [input, expected] of cases) assert.equal(formatStatus(input, 0), expected);
});

test("CLI KSP diagnostics preserve code, retryability and detail order without becoming status output", () => {
  assert.equal(describeError({ code: "E_HOST_LOST", retryable: false, message: "host refused connection", details: {
    host_error: "E_AUTH", cause: { code: "E_GIT_FAILED" }, operation_id: "op-1", phase: "review", guidance: "reconnect",
    remediation: "inspect evidence", capability: "terminal.stream", pointer: "/body/path", keyword: "type",
  } }), "E_HOST_LOST · not retryable · host refused connection · host error E_AUTH · cause E_GIT_FAILED · operation op-1 in phase review · reconnect · inspect evidence · needs capability terminal.stream · at /body/path (type)");
  assert.equal(describeError({ code: "E_FUTURE_DIAGNOSTIC", retryable: true, message: "future diagnostic", details: { pointer: "" } }),
    "E_FUTURE_DIAGNOSTIC (unknown code) · retryable · future diagnostic · at / (?)");
  assert.equal(describeError({ code: "E_NOT_FOUND", retryable: false, message: "missing" }), "E_NOT_FOUND · not retryable · missing");
});
