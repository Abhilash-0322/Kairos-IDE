// KAI-191: which screens a node offers. Only ports that greet as VNC, only this account's, and a Mac
// whose Screen Sharing leaves the account out is listed as not available, with the reason.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { NOT_ALLOWED, SCREENS_SCRIPT, listScreens, parseScreens, passwordNote } from "@kairos/remote";

test("parseScreens reads its own lines and skips the rest", () => {
  assert.deepEqual(parseScreens("build-2", "Welcome\n5900 node no\n5901 vm yes ubuntu desktop\n5902 vm yes\n99999 vm yes x\n5903 vm maybe\n"), [
    { label: "build-2", kind: "node", port: 5900, available: false, note: NOT_ALLOWED },
    { label: "ubuntu desktop", kind: "vm", port: 5901, available: true, note: null },
    { label: "VM on port 5902", kind: "vm", port: 5902, available: true, note: null },
  ]);
  assert.equal(parseScreens("build-2", `5901 vm yes a\u001b[31mb${"x".repeat(200)}`)[0].label.length, 80);
  assert.equal(parseScreens("build-2", Array.from({ length: 40 }, (_, i) => `${5901 + i} vm yes`).join("\n")).length, 16);
});

test("a VM with a kept password says where it is, and never what it is", () => {
  const [screen] = parseScreens("build-2", "5901 vm pw ubuntu desktop\n");
  assert.deepEqual(screen, { label: "ubuntu desktop", kind: "vm", port: 5901, available: true, note: passwordNote("build-2", 5901) });
  assert.match(screen.note, /ssh build-2 cat \.kairos-node\/screens\/5901\.password/);
  assert.doesNotMatch(SCREENS_SCRIPT, /cat [^|]*\.password/, "the script only tests that the file exists");
});

test("listScreens answers null only when the node did not", async () => {
  const home = process.env.TMPDIR ?? "/tmp";
  const say = (result) => listScreens(async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, ...result }), "build-2", { home });
  assert.deepEqual(await say({}), []);
  assert.equal(await say({ code: 255 }), null);
  assert.equal((await say({ stdout: "5901 vm yes a\n" })).length, 1);
});

test("the script is valid for the node's shell", () => {
  execFileSync("/bin/sh", ["-n", "-c", SCREENS_SCRIPT]);
});
