// KAI-240 lane 3: the pure parts of kairosd's Windows paths, so they run on any OS.
// The programs they name (icacls, taskkill, explorer) are never started here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { openCommand } from "../dist/open-external.js";
import { parseTasklist, runsExecutable } from "../dist/process-tree.js";
import { systemKeyStore } from "../dist/sync/host-key.js";
import { normalizeWindowsEnvironment } from "../dist/windows-env.js";
import { directCommand, parseNpmShim } from "../dist/windows-command.js";
import { makeFolderPrivate, parseWhoami, privateAclArgs } from "../dist/windows-acl.js";

const raw = String.raw;

test("each desktop gets its own opener, and macOS keeps /usr/bin/open", () => {
  assert.deepEqual(openCommand({ action: "reveal", target: "/a b/c" }, "darwin"), { file: "/usr/bin/open", args: ["-R", "/a b/c"], verbatim: false, ignoreExitCode: false });
  assert.deepEqual(openCommand({ action: "open", target: "/a b/c" }, "darwin").args, ["/a b/c"]);
  assert.deepEqual(openCommand({ action: "reveal", target: "/a b/c.md" }, "linux"), { file: "xdg-open", args: ["/a b"], verbatim: false, ignoreExitCode: false });
  const env = { SystemRoot: raw`D:\Win` };
  assert.deepEqual(openCommand({ action: "reveal", target: raw`C:\a b\c.md` }, "win32", env), { file: raw`D:\Win\explorer.exe`, args: [raw`/select,"C:\a b\c.md"`], verbatim: true, ignoreExitCode: true });
  assert.deepEqual(openCommand({ action: "open", target: "http://127.0.0.1:5/x?a=1&b=2" }, "win32", env), { file: raw`D:\Win\System32\rundll32.exe`, args: ["url.dll,FileProtocolHandler", "http://127.0.0.1:5/x?a=1&b=2"], verbatim: true, ignoreExitCode: false });
  assert.throws(() => openCommand({ action: "open", target: 'C:\\a" & calc' }, "win32", env), /quote/);
});

test("a process is recognised by its program name", () => {
  assert.equal(parseTasklist('"Claude.exe","4242","Console","1","90,112 K"\r\n'), "claude.exe");
  assert.equal(parseTasklist("INFO: No tasks are running which match the specified criteria.\r\n"), null);
  if (process.platform !== "win32") {
    assert.equal(runsExecutable(process.pid, process.execPath), true);
    assert.equal(runsExecutable(process.pid, "/no/such-program-name"), false);
  }
});

test("the support folder is limited to the user and the system account", () => {
  const sid = "S-1-5-21-1111111111-222222222-3333333333-1001";
  assert.equal(parseWhoami(`"pc\\name","${sid}"\r\n`), sid);
  assert.equal(parseWhoami('"azuread\\name","S-1-12-1-1-2-3-4"'), "S-1-12-1-1-2-3-4");
  assert.equal(parseWhoami("ERROR"), null);
  const calls = [];
  const runner = (file, args) => {
    calls.push([file, args]);
    return file.endsWith("whoami.exe") ? { code: 0, output: `"pc\\name","${sid}"` } : { code: 0, output: "" };
  };
  makeFolderPrivate(raw`C:\kairos`, runner, { SystemRoot: raw`C:\Windows` });
  assert.deepEqual(calls[1], [raw`C:\Windows\System32\icacls.exe`, [raw`C:\kairos`, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`, "*S-1-5-18:(OI)(CI)F", "/q"]]);
  assert.deepEqual(privateAclArgs("x", sid), ["x", ...calls[1][1].slice(1)]);
});

test("a folder Windows will not protect stops the start", () => {
  assert.throws(() => makeFolderPrivate("x", () => ({ code: null, output: "not found" }), {}), /SID is unknown/);
  const denied = (file) => (file.endsWith("whoami.exe") ? { code: 0, output: "S-1-5-21-1-2-3-4" } : { code: 5, output: "Access is denied." });
  assert.throws(() => makeFolderPrivate("x", denied, {}), /could not make x private: Access is denied/);
});

test("sync says it is not available where there is no key store", async () => {
  await assert.rejects(systemKeyStore("win32").get("host"), /not available on Windows/);
  await assert.rejects(systemKeyStore("linux").set("host", "x"), /not available on linux/);
});

test("PATH and HOME get the names the rest of Kairos reads", () => {
  const env = { Path: raw`C:\a;C:\b`, USERPROFILE: raw`C:\Users\u` };
  normalizeWindowsEnvironment(env);
  assert.deepEqual(env, { PATH: raw`C:\a;C:\b`, HOME: raw`C:\Users\u`, USERPROFILE: raw`C:\Users\u` });
  normalizeWindowsEnvironment(env);
  assert.equal(env.HOME, raw`C:\Users\u`);
  const own = { HOME: raw`D:\home`, USERPROFILE: "x" };
  normalizeWindowsEnvironment(own);
  assert.deepEqual(own, { HOME: raw`D:\home`, USERPROFILE: "x" });
});

test("an npm .cmd file is replaced by the program behind it, with the arguments untouched", () => {
  const script = '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const native = '@ECHO off\r\n"%dp0%\\node_modules\\claude\\bin\\claude.exe"   %*\r\n';
  assert.deepEqual(parseNpmShim(native), { node: false, target: raw`node_modules\claude\bin\claude.exe` });
  assert.equal(parseNpmShim("@echo off\r\necho hi %*\r\n"), null);
  assert.equal(parseNpmShim('"%_prog%" "%dp0%\\a.py" %*'), null);
  const seams = { platform: "win32", read: () => script, exists: () => false, node: raw`K:\node.exe` };
  const prompt = 'say "hi" & calc %PATH%';
  assert.deepEqual(directCommand([raw`C:\npm\codex.cmd`, prompt], seams), [raw`K:\node.exe`, raw`C:\npm\node_modules\@openai\codex\bin\codex.js`, prompt]);
  assert.equal(directCommand([raw`C:\npm\codex.cmd`], { ...seams, exists: () => true })[0], raw`C:\npm\node.exe`);
  assert.deepEqual(directCommand([raw`C:\npm\claude.cmd`, prompt], { ...seams, read: () => native }), [raw`C:\npm\node_modules\claude\bin\claude.exe`, prompt]);
  assert.deepEqual(directCommand([raw`C:\x\codex.exe`, prompt], seams), [raw`C:\x\codex.exe`, prompt]);
  assert.deepEqual(directCommand(["/usr/bin/x.cmd", prompt], { ...seams, platform: "darwin" }), ["/usr/bin/x.cmd", prompt]);
  assert.throws(() => directCommand([raw`C:\x\own.bat`], { ...seams, read: () => "echo %*" }), /cannot start safely/);
});
