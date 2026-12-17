// tap.mjs: summary counts and per-skip naming from TAP output (KAI-031).
import assert from "node:assert/strict";
import { test } from "node:test";
import { junitSkipLines, parseJunitSkips, parseSkips, skipLines, tapCount } from "../tap.mjs";

const SAMPLE = `TAP version 13
ok 1 - a passing test
  ---
  duration_ms: 1.5
  ...
ok 2 - a skipped test # SKIP needs a PTY host binary in KAIROS_PTY_BIN
  ---
  duration_ms: 0.1
  ...
ok 3 - another skip # SKIP
  ---
  ...
# tests 3
# pass 1
# fail 0
# cancelled 0
# skipped 2
# todo 0
`;

test("tapCount reads summary lines", () => {
  assert.equal(tapCount(SAMPLE, "tests"), 3);
  assert.equal(tapCount(SAMPLE, "pass"), 1);
  assert.equal(tapCount(SAMPLE, "skipped"), 2);
  assert.equal(tapCount(SAMPLE, "cancelled"), 0);
  assert.equal(tapCount(SAMPLE, "missing"), 0);
});

test("parseSkips names every skipped test with its reason", () => {
  assert.deepEqual(parseSkips(SAMPLE), [
    { test: "a skipped test", reason: "needs a PTY host binary in KAIROS_PTY_BIN" },
    { test: "another skip", reason: "no reason given" },
  ]);
  assert.deepEqual(parseSkips("ok 1 - fine\n"), []);
});

test("skipLines prefixes the scope so ci:local can collect them", () => {
  assert.deepEqual(skipLines("ws", SAMPLE), [
    "skip ws: a skipped test — needs a PTY host binary in KAIROS_PTY_BIN",
    "skip ws: another skip — no reason given",
  ]);
});

const JUNIT = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
	<testcase name="a &quot;skipped&quot; test" time="0.001" classname="test" file="/repo/services/x/test/one.test.mjs">
		<skipped type="skipped" message="needs a PTY host binary"/>
	</testcase>
	<testcase name="a passing test" time="0.2" classname="test" file="/repo/services/x/test/one.test.mjs"/>
</testsuites>
`;

test("parseJunitSkips names the test, its file, and the unescaped reason", () => {
  assert.deepEqual(parseJunitSkips(JUNIT), [
    { test: 'a "skipped" test', file: "/repo/services/x/test/one.test.mjs", reason: "needs a PTY host binary" },
  ]);
  assert.deepEqual(parseJunitSkips("<testsuites/>"), []);
});

test("junitSkipLines strips the repo prefix from the file", () => {
  assert.deepEqual(junitSkipLines("services/x", JUNIT, "/repo/"), [
    'skip services/x: a "skipped" test — needs a PTY host binary (services/x/test/one.test.mjs)',
  ]);
});
