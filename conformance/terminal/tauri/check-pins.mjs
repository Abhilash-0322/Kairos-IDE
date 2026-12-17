// Proves the harness crate adds no crate or version beyond the desktop
// crate's approved set (KAI-073 D1, option A): its direct dependencies are
// pre-approved crates at the exact pins in apps/desktop/src-tauri/Cargo.toml,
// and every package in its Cargo.lock appears with the same version and
// checksum in apps/desktop/src-tauri/Cargo.lock.
// Usage: node conformance/terminal/tauri/check-pins.mjs (exit 1 on a violation)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const APPROVED = ["tauri", "tauri-build", "tauri-plugin-updater", "tauri-plugin-notification", "tauri-plugin-single-instance", "serde", "serde_json"];

/** Minimal Cargo.lock reader: one entry per [[package]] with name, version, source, checksum. */
export function parseLock(text) {
  return text
    .split(/^\[\[package\]\]$/m)
    .slice(1)
    .map((block) => Object.fromEntries([...block.matchAll(/^(name|version|source|checksum) = "([^"]*)"$/gm)].map((m) => [m[1], m[2]])));
}

/** Direct dependencies of a Cargo.toml: name -> version requirement. */
export function directDeps(text) {
  const deps = {};
  let section = null;
  for (const line of text.split("\n")) {
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1];
      continue;
    }
    if (section !== "dependencies" && section !== "build-dependencies") continue;
    const m = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]+)"|\{[^}]*version\s*=\s*"([^"]+)")/);
    if (m) deps[m[1]] = m[2] ?? m[3];
  }
  return deps;
}

export function checkPins({ harnessToml, harnessLock, desktopToml, desktopLock }) {
  const problems = [];
  const desktopDeps = directDeps(desktopToml);
  for (const [name, req] of Object.entries(directDeps(harnessToml))) {
    if (!APPROVED.includes(name)) problems.push(`${name} is not a pre-approved crate`);
    if (!/^=\d+\.\d+\.\d+$/.test(req)) problems.push(`${name} ${req} is not an exact = pin`);
    if (desktopDeps[name] !== undefined && desktopDeps[name] !== req) problems.push(`${name} ${req} differs from the desktop pin ${desktopDeps[name]}`);
  }
  const desktop = new Map(parseLock(desktopLock).map((p) => [`${p.name}@${p.version}`, p]));
  const harness = parseLock(harnessLock);
  for (const p of harness) {
    if (p.source === undefined) continue; // the harness crate itself
    const match = desktop.get(`${p.name}@${p.version}`);
    if (!match) problems.push(`${p.name} ${p.version} is not in the desktop Cargo.lock`);
    else if (match.checksum !== p.checksum) problems.push(`${p.name} ${p.version} checksum differs from the desktop Cargo.lock`);
  }
  return { ok: problems.length === 0, problems, packages: harness.length };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
  const result = checkPins({
    harnessToml: read("./Cargo.toml"),
    harnessLock: read("./Cargo.lock"),
    desktopToml: read("../../../apps/desktop/src-tauri/Cargo.toml"),
    desktopLock: read("../../../apps/desktop/src-tauri/Cargo.lock"),
  });
  for (const p of result.problems) console.error(`check-pins: ${p}`);
  console.log(`check-pins: ${result.packages} locked packages, ${result.problems.length} problems`);
  process.exit(result.ok ? 0 : 1);
}
