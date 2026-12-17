// KAI-082: the WKWebView harness's Node-side pieces. The browser shims must
// behave like the Node APIs the job modules use, or a WKWebView mismatch could
// be a shim bug instead of an engine difference.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Buffer as ShimBuffer } from "../../terminal/tauri/web/shims/buffer.mjs";
import { createHash as shimHash, sha256Bytes } from "../../terminal/tauri/web/shims/crypto.mjs";
import { join as shimJoin } from "../../terminal/tauri/web/shims/path.mjs";
import { fileURLToPath as shimFileURLToPath } from "../../terminal/tauri/web/shims/url.mjs";
import { checkPins, directDeps, parseLock } from "../../terminal/tauri/check-pins.mjs";
import { compareReports, mergeReports } from "../../terminal/tauri/compare.mjs";
import { configFreeze, harnessParams, parseArgs } from "../../terminal/tauri/run.mjs";

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("sha256 shim matches node:crypto across padding boundaries and corpus files", () => {
  for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 70_000]) {
    const bytes = randomBytes(length);
    assert.equal(Buffer.from(sha256Bytes(bytes)).toString("hex"), createHash("sha256").update(bytes).digest("hex"), `length ${length}`);
  }
  const text = "snapshot payload ✓ 日本語 \x1b[1;31m";
  assert.equal(shimHash("sha256").update(text).digest("hex"), createHash("sha256").update(text).digest("hex"));
  const fixture = readFileSync(new URL("../../terminal/corpus/vim-edit-session.json", import.meta.url));
  assert.equal(shimHash("sha256").update(fixture).digest("hex"), createHash("sha256").update(fixture).digest("hex"));
});

test("Buffer shim round-trips the encodings the job modules use", () => {
  const bytes = randomBytes(5000);
  const b64 = Buffer.from(bytes).toString("base64");
  assert.deepEqual([...ShimBuffer.from(b64, "base64")], [...bytes]);
  assert.equal(ShimBuffer.from(bytes).toString("base64"), b64);
  assert.equal(ShimBuffer.from(bytes).toString("latin1"), Buffer.from(bytes).toString("latin1"));
  assert.equal(ShimBuffer.from(bytes).toString("hex"), Buffer.from(bytes).toString("hex"));
  assert.equal(ShimBuffer.from("\x1b[<0;13;6M", "latin1").toString("hex"), Buffer.from("\x1b[<0;13;6M", "latin1").toString("hex"));
  assert.equal(ShimBuffer.from("日本語 ✓", "utf8").toString("utf8"), "日本語 ✓");
  assert.ok(ShimBuffer.isBuffer(ShimBuffer.from("x")));
});

test("path and url shims resolve corpus paths the way corpus.mjs builds them", () => {
  assert.equal(shimJoin("/a/b/corpus/", "index.json"), "/a/b/corpus/index.json");
  assert.equal(shimJoin("/a/b/", "../c", "./d.json"), "/a/c/d.json");
  assert.equal(shimFileURLToPath("file:///x/y%20z/corpus/"), "/x/y z/corpus/");
});

test("harness crate pins match the desktop crate's approved set", () => {
  const files = {
    harnessToml: read("../../terminal/tauri/Cargo.toml"),
    harnessLock: read("../../terminal/tauri/Cargo.lock"),
    desktopToml: read("../../../apps/desktop/src-tauri/Cargo.toml"),
    desktopLock: read("../../../apps/desktop/src-tauri/Cargo.lock"),
  };
  const result = checkPins(files);
  assert.deepEqual(result.problems, []);
  assert.ok(result.packages > 100);
  assert.deepEqual(Object.keys(directDeps(files.harnessToml)).sort(), ["serde_json", "tauri", "tauri-build"]);
});

test("pin check rejects an unapproved crate, a loose pin, and a version the desktop lock lacks", () => {
  const desktopToml = '[dependencies]\ntauri = { version = "=2.12.7", features = [] }\n';
  const desktopLock = '[[package]]\nname = "tauri"\nversion = "2.12.7"\nsource = "registry+x"\nchecksum = "aa"\n';
  const harnessToml = '[dependencies]\ntauri = "=2.12.6"\nlibc = "0.2"\n';
  const harnessLock = `${desktopLock}\n[[package]]\nname = "libc"\nversion = "0.2.1"\nsource = "registry+x"\nchecksum = "bb"\n`;
  const { problems } = checkPins({ harnessToml, harnessLock, desktopToml, desktopLock });
  assert.ok(problems.some((p) => p.includes("libc is not a pre-approved crate")));
  assert.ok(problems.some((p) => p.includes("libc 0.2 is not an exact = pin")));
  assert.ok(problems.some((p) => p.includes("differs from the desktop pin")));
  assert.ok(problems.some((p) => p.includes("libc 0.2.1 is not in the desktop Cargo.lock")));
  assert.equal(parseLock(desktopLock)[0].checksum, "aa");
});

test("compare flags a job whose summary lines differ between engines", () => {
  const report = (lines, outcome) => ({ lines: [...lines.map((summary) => ({ summary })), { final: true, ok: Object.values(outcome).every((o) => o.ok), outcome }] });
  const electron = report(["pass sync: 52 cuts", "pass mouse 1000+1006: reference 1b restored 1b"], { sync: { ok: true }, mouse: { ok: true } });
  assert.equal(compareReports(electron, electron).match, true);
  const webkit = report(["pass sync: 52 cuts", "FAIL mouse 1000+1006: reference 1b restored 00"], { sync: { ok: true }, mouse: { ok: false } });
  const diff = compareReports(electron, { lines: [{ engine: {} }, ...webkit.lines] });
  assert.equal(diff.match, false);
  assert.deepEqual(diff.only_webkit, ["FAIL mouse 1000+1006: reference 1b restored 00"]);
  assert.deepEqual(diff.per_job.filter((j) => !j.same_outcome).map((j) => j.job), ["mouse"]);
  // Split runs merge back to the same verdicts as one run.
  const split = mergeReports([report(["pass sync: 52 cuts"], { sync: { ok: true } }), report(["pass mouse 1000+1006: reference 1b restored 1b"], { mouse: { ok: true } })]);
  assert.equal(compareReports(electron, split).match, true);
  const broken = mergeReports([report(["pass sync: 52 cuts"], { sync: { ok: true } }), { lines: [{ final: true, ok: false, error: "watchdog" }] }]);
  assert.equal(compareReports(electron, broken).match, false);
  // Parity in chunks: counts sum, per-chunk TOTAL lines drop out of the line diff.
  const whole = report(["a.json: 2 cuts", "b.json: 3 cuts", "parity TOTAL: 2 fixtures, 5 cuts"], { parity: { ok: true, failures: 0, cuts: 5, parity: 5 } });
  const chunks = mergeReports([
    report(["a.json: 2 cuts", "parity TOTAL: 1 fixtures, 2 cuts"], { parity: { ok: true, failures: 0, cuts: 2, parity: 2 } }),
    report(["b.json: 3 cuts", "parity TOTAL: 1 fixtures, 3 cuts"], { parity: { ok: true, failures: 0, cuts: 3, parity: 3 } }),
  ]);
  assert.equal(compareReports(whole, chunks).match, true);
  const chunkFail = mergeReports([report(["a.json: 2 cuts"], { parity: { ok: true, failures: 0, cuts: 2, parity: 2 } }), report(["b.json: 3 cuts"], { parity: { ok: false, failures: 1, cuts: 3, parity: 3 } })]);
  assert.deepEqual(chunkFail.lines.at(-1).outcome.parity, { ok: false, failures: 1, cuts: 5, parity: 5 });
});

test("run.mjs arguments pick the page, mode, and visibility", () => {
  assert.deepEqual(
    { ...parseArgs(["parity", "--out", "x.json"]) },
    { what: "parity", mode: "jobs", page: "index", renderer: "dom", freeze: null, cspConfig: null, throttle: false, unstable: false, prefocus: false, fixtures: null, out: "x.json", build: true, run: true, visible: false, watchdog: 3000 },
  );
  assert.equal(parseArgs(["webgl"]).visible, true);
  assert.equal(parseArgs(["mouse", "--unstable"]).unstable, true, "KAI-116: build with tauri/unstable, as the desktop's preview feature does");
  assert.equal(parseArgs(["drill"]).watchdog, 3600);
  assert.equal(parseArgs(["sync", "--page", "open", "--no-build"]).page, "open");
  assert.throws(() => parseArgs(["nope"]), /unknown job/);
  assert.throws(() => parseArgs(["mouse,nope"]), /unknown job nope/);
  assert.equal(harnessParams(parseArgs(["mutation,tracked"]), {}).job, "mutation,tracked");
  assert.deepEqual(harnessParams(parseArgs(["parity", "--fixtures", "a.json,b.json"]), {}).fixtures, ["a.json", "b.json"]);
  assert.throws(() => parseArgs(["sync", "--page", "x"]), /--page/);
  assert.deepEqual(harnessParams({ ...parseArgs(["mouse"]), freeze: true }, {}), { mode: "jobs", freeze_prototype: true, env: { KAI007_SERIALIZER: "extended" }, job: "mouse", renderer: "dom" });
  assert.equal(parseArgs(["all", "--renderer", "webgl"]).visible, true);
  assert.equal(harnessParams(parseArgs(["sync", "--no-freeze"]), {}).freeze_prototype, false);
  assert.equal(parseArgs(["sync", "--freeze"]).freeze, true);
  // The default follows the product config's app.security.freezePrototype.
  const productFreeze = JSON.parse(read("../../../apps/desktop/src-tauri/tauri.conf.json")).app.security.freezePrototype === true;
  assert.equal(configFreeze(fileURLToPath(new URL("../../../apps/desktop/src-tauri/tauri.conf.json", import.meta.url))), productFreeze);
  assert.throws(() => parseArgs(["all", "--renderer", "canvas"]), /--renderer/);
});
