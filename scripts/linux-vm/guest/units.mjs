// KAI-120 harness stand-in for P.5 (systemd user units). Not a product
// installer: it reuses the product's runtime staging (scripts/cli-runtime.mjs)
// and takes each unit's program arguments from the macOS LaunchAgent the
// product generates (scripts/service-units.mjs), so the two cannot drift.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const repo = join(homedir(), "kairos");
const sha = process.env.KVM_SHA;
const host = process.env.KAIROS_PTY_BIN;
const { stageRuntime } = await import(join(repo, "scripts/cli-runtime.mjs"));
const { servicePlist } = await import(join(repo, "scripts/service-units.mjs"));
const { defaultSupport } = await import(join(repo, "services/kairosd/dist/paths.js"));

const support = defaultSupport();
const runtime = join(support, "runtime", `cli-${sha}`);
const units = join(homedir(), ".config", "systemd", "user");
const run = (command, args, check = true) => {
  const result = spawnSync(command, args, { encoding: "utf8" });
  process.stdout.write(`$ ${command} ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  if (check && result.status !== 0) throw new Error(`${command} ${args.join(" ")} exited ${result.status}`);
  return result;
};

for (const dir of [join(homedir(), ".cache", "kairos"), join(support, "runtime"), join(support, "run"), join(support, "logs"), units, join(homedir(), ".local", "bin")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
run("systemctl", ["--user", "stop", "kairosd.service", "kairos-pty.service"], false);
if (!existsSync(runtime)) {
  const staging = `${runtime}.staging`;
  rmSync(staging, { recursive: true, force: true });
  stageRuntime({ repo, out: staging, runtime, commit: sha, node: process.execPath, host });
  run("mv", [staging, runtime]);
}

const unescape = (text) => text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
const quote = (arg) => `"${arg.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
function programArguments(unit) {
  const plist = servicePlist(unit, runtime, support);
  const array = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(plist)?.[1];
  if (!array) throw new Error(`no ProgramArguments in the ${unit} plist`);
  return [...array.matchAll(/<string>(.*?)<\/string>/gs)].map((match) => unescape(match[1]));
}

const hostArgs = programArguments("host");
const coordinatorArgs = programArguments("coordinator");
writeFileSync(join(units, "kairos-pty.service"), `# KAI-120 harness stand-in for P.5; arguments from the macOS LaunchAgent.
[Unit]
Description=Kairos PTY host (kairos-pty)

# kairosd writes the token at startup; the macOS host is kickstarted by kairosd after that.
After=kairosd.service

[Service]
ExecStartPre=/usr/bin/timeout 15 /bin/sh -c ${quote(`until [ -r ${quote(hostArgs[hostArgs.indexOf("--token-file") + 1])} ]; do sleep 0.2; done`)}
ExecStart=${hostArgs.map(quote).join(" ")}
Restart=no
StandardError=append:${join(support, "logs", "kairos-pty.stderr.log")}

[Install]
WantedBy=default.target
`);
writeFileSync(join(units, "kairosd.service"), `# KAI-120 harness stand-in for P.5; arguments from the macOS LaunchAgent.
# The LaunchAgent's KAIROS_PTY_LAUNCHD_LABEL has no systemd counterpart yet, so
# kairosd pulls kairos-pty.service in, and the host starts once the token exists.
[Unit]
Description=Kairos coordinator (kairosd)
Wants=kairos-pty.service

[Service]
ExecStart=${coordinatorArgs.map(quote).join(" ")}
Restart=on-failure
RestartSec=5
StandardError=append:${join(support, "logs", "kairosd.stderr.log")}

[Install]
WantedBy=default.target
`);
run("systemctl", ["--user", "daemon-reload"]);
run("systemctl", ["--user", "enable", "kairos-pty.service", "kairosd.service"]);
run("systemctl", ["--user", "start", "kairosd.service"]);
run("systemctl", ["--user", "start", "kairos-pty.service"]);

const link = join(homedir(), ".local", "bin", "kairos");
rmSync(link, { force: true });
symlinkSync(join(runtime, "bin", "kairos"), link);

// Readiness, first as a user types it (no flags), then with the explicit
// support and socket install-cli's readiness probe uses (readinessArgs).
async function probe(extra) {
  const until = Date.now() + 20_000;
  while (Date.now() < until) {
    const result = spawnSync(link, ["session", "list", "--json", ...extra], { encoding: "utf8", timeout: 2_000 });
    if (result.status === 0) return true;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const last = spawnSync(link, ["session", "list", "--json", ...extra], { encoding: "utf8", timeout: 2_000 });
  console.log(`probe ${extra.join(" ") || "(no flags)"} failed: exit ${last.status}\n${last.stdout}${last.stderr}`);
  return false;
}
const explicit = ["--support", support, "--socket", join(support, "run", "ksp.sock")];
const plain = await probe([]);
const cliArgs = plain ? [] : (await probe(explicit)) ? explicit : null;
writeFileSync(join(homedir(), ".cache", "kairos", "cli-args.json"), `${JSON.stringify(cliArgs)}\n`);
if (!plain && cliArgs) console.log("FINDING: `kairos` with no flags cannot reach the installed kairosd; it answers only with --support/--socket (default CLI endpoint and the unit's endpoint differ on Linux)");
if (!cliArgs) {
  run("journalctl", ["--user", "-u", "kairosd.service", "-u", "kairos-pty.service", "--no-pager", "-n", "80"], false);
  const stderr = join(support, "logs", "kairosd.stderr.log");
  if (existsSync(stderr)) console.log(readFileSync(stderr, "utf8").slice(-4000));
  throw new Error("kairosd did not answer `kairos session list` within 20 s, with or without explicit --support/--socket");
}
console.log(`installed: runtime ${runtime}, CLI ${link}, support ${support}`);
