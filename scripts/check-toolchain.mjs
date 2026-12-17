// Proves the running tools match their pins. Homebrew's cargo ignores
// rust-toolchain.toml, so without this a drifted compiler would pass unnoticed.
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const manifest = JSON.parse(read("package.json"));
const output = (command) => execSync(command, { encoding: "utf8" }).trim();

const checks = [
  ["node", manifest.devEngines.runtime.version, process.versions.node],
  ["pnpm", manifest.packageManager.split("@")[1], output("pnpm --version")],
  ["rustc", /^channel = "(.+)"$/m.exec(read("rust-toolchain.toml"))[1], output("rustc --version").split(" ")[1]],
];

let failed = false;
for (const [tool, expected, actual] of checks) {
  const ok = expected === actual;
  console.log(`${ok ? "ok" : "FAIL"} ${tool}: expected ${expected}, found ${actual}`);
  failed ||= !ok;
}
process.exit(failed ? 1 : 0);
