// M13-C2 signature half: every nested Mach-O in Kairos.app, including .node
// addons, spawn-helper, and the daemon Node, verifies with
// `codesign --verify --strict`, and the bundle verifies with --deep --strict.
//
// --expect adhoc          Phase 0: every binary ad hoc signed, no Team ID
// --expect developer-id   release: one Team ID everywhere, hardened runtime and
//                         a secure timestamp on every binary, then spctl
//
// Usage: node conformance/packaging/verify-signatures.mjs --app <Kairos.app> --expect adhoc|developer-id [--out <json>]
import { spawnSync } from "node:child_process";
import { openSync, readdirSync, readSync, closeSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const MAGIC = new Set([0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xcefaedfe]);

function isMachO(file) {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    return readSync(fd, head, 0, 4, 0) === 4 && MAGIC.has(head.readUInt32BE(0));
  } finally {
    closeSync(fd);
  }
}

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) return [];
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8" });
  return { code: result.status, out: `${result.stdout}${result.stderr}`.trim() };
}

export function describe(file) {
  const info = run("codesign", ["-dvv", file]).out;
  return {
    signature: /^Signature=(.+)$/m.exec(info)?.[1] ?? (/^Authority=(.+)$/m.exec(info) ? "certificate" : null),
    teamId: /^TeamIdentifier=(.+)$/m.exec(info)?.[1] ?? null,
    flags: /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(info)?.[1] ?? "",
    timestamp: /^Timestamp=(.+)$/m.exec(info)?.[1] ?? null,
    authority: /^Authority=(.+)$/m.exec(info)?.[1] ?? null,
  };
}

export function verifyApp(app, expect) {
  const binaries = walk(app).filter(isMachO);
  const rows = binaries.map((file) => {
    const verify = run("codesign", ["--verify", "--strict", "--verbose=2", file]);
    const meta = describe(file);
    const problems = [];
    if (verify.code !== 0) problems.push(`codesign --verify --strict: ${verify.out}`);
    if (expect === "adhoc" && meta.signature !== "adhoc") problems.push(`expected ad hoc, got ${meta.signature}`);
    if (expect === "developer-id") {
      if (!meta.authority?.startsWith("Developer ID Application:")) problems.push(`authority ${meta.authority}`);
      if (!meta.flags.includes("runtime")) problems.push("hardened runtime off");
      if (!meta.timestamp) problems.push("no secure timestamp");
    }
    return { path: relative(app, file), ...meta, ok: problems.length === 0, problems };
  });
  const teams = new Set(rows.map((row) => row.teamId));
  const deep = run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app]);
  const result = { app, expect, binaries: rows.length, deep: { ok: deep.code === 0, out: deep.out.split("\n").slice(-2).join("\n") }, teamIds: [...teams], rows };
  if (expect === "developer-id") {
    const spctl = run("spctl", ["-a", "-vv", app]);
    result.spctl = { ok: spctl.code === 0 && /source=Notarized Developer ID/.test(spctl.out), out: spctl.out };
    result.oneTeam = teams.size === 1 && !teams.has("not set") && !teams.has(null);
  }
  result.pass = result.deep.ok && rows.every((row) => row.ok) && (expect !== "developer-id" || (result.spctl.ok && result.oneTeam));
  return result;
}

function value(argv, flag) {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const app = value(argv, "--app");
  const expect = value(argv, "--expect");
  if (!app || !["adhoc", "developer-id"].includes(expect)) {
    console.error("usage: verify-signatures.mjs --app <Kairos.app> --expect adhoc|developer-id [--out <json>]");
    process.exit(2);
  }
  const result = verifyApp(app, expect);
  const text = `${JSON.stringify(result, null, 2)}\n`;
  const out = value(argv, "--out");
  if (out) writeFileSync(out, text);
  process.stdout.write(text);
  process.exit(result.pass ? 0 : 1);
}
