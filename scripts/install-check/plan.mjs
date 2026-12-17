// KAI-240: the install steps the container checks run, and the distributions they run on.
// Each step is one Podman container. `needs` names the steps whose output it uses.
import { readFileSync } from "node:fs";

export const USER = "kairos";
export const HOME = `/home/${USER}`;
// Ubuntu's image already has a user 1000.
export const UID = "1001";

const guest = (name) => readFileSync(new URL(`guest/${name}.sh`, import.meta.url), "utf8");

// The base image stands for a normal installation of the system: a user, sudo, and a systemd that can
// hold a user session. Nothing Kairos needs to build or run is added here, so a missing entry in
// scripts/dependencies.json still fails its step.
const user = `RUN useradd --create-home --shell /bin/bash --uid ${UID} ${USER} && echo '${USER} ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/${USER} && mkdir -p /var/lib/systemd/linger && touch /var/lib/systemd/linger/${USER}`;
const apt = (image) => `FROM ${image}\nRUN apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends sudo systemd systemd-sysv dbus-user-session libpam-systemd && rm -rf /var/lib/apt/lists/*\n${user}\n`;

export const DISTROS = {
  "ubuntu-24.04": { containerfile: apt("docker.io/library/ubuntu:24.04") },
  "ubuntu-26.04": { containerfile: apt("docker.io/library/ubuntu:26.04") },
  "debian-12": { containerfile: apt("docker.io/library/debian:12-slim") },
  "debian-13": { containerfile: apt("docker.io/library/debian:13-slim") },
  "fedora-45": { containerfile: `FROM registry.fedoraproject.org/fedora-minimal:45\nRUN dnf install -y --setopt=install_weak_deps=False sudo systemd shadow-utils util-linux dnf && dnf clean all\n${user}\n` },
};

/**
 * heavy:  compiles Rust, so on macOS it waits for the machine-wide heavy lock (scripts/heavy.mjs)
 * commit: the container's system packages become the image the later steps use
 * init:   the container boots systemd, and the script runs as the lingering user. kairos-pty's tests
 *         need it too: one expects more than 10 processes, and a plain container has about 3
 * roomyTemp: the temporary folder is in memory and reports 3 GiB free. kairos-pty stops recording
 *         under 2 GiB, so its recording tests fail in a nearly full Podman machine
 */
export const STEPS = [
  { name: "dependencies", needs: [], minutes: 20, image: "base", commit: "deps", script: guest("dependencies"), proves: "install.sh takes a bare system to Node, pnpm, Rust, a C compiler and Git" },
  { name: "packages", needs: ["dependencies"], minutes: 20, image: "deps", script: guest("packages"), proves: "pnpm install from the lockfile; node-pty and better-sqlite3 load" },
  { name: "build", needs: ["packages"], minutes: 20, image: "deps", script: guest("build"), proves: "the TypeScript, renderer and phone app build" },
  { name: "terminal-host", needs: ["build"], minutes: 30, image: "deps", heavy: true, script: guest("terminal-host"), proves: "install.sh builds kairos-pty" },
  { name: "services", needs: ["terminal-host"], minutes: 30, image: "deps", heavy: true, init: true, script: guest("services"), proves: "install-cli stages the runtime, systemd runs it, the CLI answers, a terminal starts" },
  { name: "services-update", needs: ["services"], minutes: 30, image: "deps", heavy: true, init: true, script: guest("services-update"), proves: "a newer commit is refused while a terminal is open, and replaces both services once it is closed" },
  { name: "services-survival", needs: ["services"], minutes: 10, image: "deps", init: true, script: guest("services-survival"), proves: "agents outlive a kairosd restart and crash, and remove --drain uninstalls both services" },
  { name: "services-no-systemd", needs: ["services"], minutes: 15, image: "deps", heavy: true, script: guest("services-no-systemd"), proves: "without systemd the installer says the services are not running, and ensure starts them" },
  { name: "terminal-host-tests", needs: ["terminal-host"], minutes: 45, image: "deps", heavy: true, init: true, roomyTemp: true, script: guest("terminal-host-tests"), proves: "kairos-pty's own tests pass" },
  { name: "broken-step", needs: ["dependencies"], minutes: 10, image: "deps", script: guest("broken-step"), proves: "a failed step prints its name and log, and the reporter writes the right issue without personal details" },
  { name: "desktop-dependencies", needs: ["dependencies"], minutes: 20, image: "deps", commit: "app", script: guest("desktop-dependencies"), proves: "install.sh adds what only the desktop app needs" },
  { name: "desktop-check", needs: ["build", "desktop-dependencies"], minutes: 60, image: "app", heavy: true, script: guest("desktop-check"), proves: "the desktop app's Rust code compiles (cargo check, no link)" },
];

/** The steps a run performs: all, from one on, or named ones. */
export function selectSteps({ from = null, only = [] } = {}, steps = STEPS) {
  const names = steps.map((step) => step.name);
  for (const name of [...only, ...(from ? [from] : [])]) if (!names.includes(name)) throw new Error(`Unknown step ${name}; the steps are ${names.join(", ")}`);
  if (only.length) return steps.filter((step) => only.includes(step.name));
  return from ? steps.slice(names.indexOf(from)) : steps;
}

/** The unmet needs of a step, given each step's latest result for the same source. */
export const unmet = (step, results) => step.needs.filter((need) => results[need]?.status !== "passed");

export const duration = (ms) => (ms === null || ms === undefined ? "" : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} m ${Math.round((ms % 60_000) / 1000)} s`);
const mib = (bytes) => (bytes === null || bytes === undefined ? "" : `${bytes > 0 ? "+" : ""}${Math.round(bytes / 2 ** 20)} MiB`);

/** The closing table. Only a step that ran and exited 0 says "passed". */
export function table(results, steps = STEPS) {
  const rows = steps.map(({ name }) => {
    const result = results[name];
    if (!result) return [name, "NOT RUN", "", "", "not selected"];
    const label = { passed: "passed", failed: "FAILED", blocked: "NOT RUN" }[result.status] ?? "UNKNOWN";
    return [name, label, duration(result.ms), mib(result.diskBytes), [result.note, result.commit?.slice(0, 8)].filter(Boolean).join(", ")];
  });
  return ["| Step | Result | Time | Disk | Note |", "|---|---|---|---|---|", ...rows.map((row) => `| ${row.join(" | ")} |`)].join("\n");
}
