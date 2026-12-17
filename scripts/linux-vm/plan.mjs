// KAI-120: the pure half of the Linux VM harness (scripts/linux-vm/vm.mjs).
// Step order, per-step caps, the night window, the host disk guard and the
// result file are decided here, without touching the VM, so the rules can be
// unit-tested on the Mac (scripts/test/linux-vm.test.mjs).

export const INSTANCE = "kairos-linux";
export const LANE = "lima-ubuntu-24.04-arm64";
export const GIB = 1024 ** 3;
/** The task's disk rule: the VM never leaves less than this free on the host volume. */
export const HOST_RESERVE_BYTES = 5 * GIB;
/** Every heavy job is capped at 60 minutes (project rule). */
export const MAX_CAP_MINUTES = 60;
/** Steps start only between 22:00 and 07:00 local time. */
export const NIGHT = { startHour: 22, endHour: 7 };

// growGiB is the step's estimated worst-case new host disk use (the guest disk
// is sparse, so guest writes land on the host volume). A step refuses to start
// unless free space minus growGiB stays above the reserve, and a watcher stops
// the VM mid-step if free space falls under the reserve anyway.
// needs: steps whose success this step consumes (its inputs), nothing else.
export const STEPS = [
  { name: "provision", capMinutes: 30, growGiB: 1.6, needs: [], what: "create or start the Lima VM (Ubuntu 24.04 minimal arm64, vz)" },
  { name: "sync", capMinutes: 10, growGiB: 0.1, needs: ["provision"], what: "clone main at the run's commit from a host git bundle" },
  { name: "toolchain", capMinutes: 45, growGiB: 1.6, needs: ["sync"], what: "apt build deps, Node and pnpm at the package.json pins, Rust at rust-toolchain.toml" },
  { name: "build", capMinutes: 50, growGiB: 1.5, needs: ["toolchain"], what: "pnpm install --frozen-lockfile, pins and toolchain checks, pnpm run build, release kairos-pty" },
  { name: "install", capMinutes: 15, growGiB: 0.2, needs: ["build"], what: "the product's own installer (scripts/install-cli.mjs), as a Linux user would run it" },
  { name: "units", capMinutes: 15, growGiB: 0.3, needs: ["build"], what: "harness stand-in for P.5: product-staged runtime, kairosd and kairos-pty as systemd user units, the kairos CLI" },
  { name: "test-unit", capMinutes: 60, growGiB: 0.3, needs: ["build"], what: "pnpm run test with KAIROS_PTY_BIN and KAIROS_KSP_FLOOD=1" },
  { name: "test-rust", capMinutes: 45, growGiB: 0.8, needs: ["build"], what: "cargo test --locked -p kairos-pty" },
  { name: "test-conformance", capMinutes: 45, growGiB: 0.1, needs: ["build"], what: "PTY, survival, terminal and KSP conformance suites, one report each" },
  { name: "smoke-cli", capMinutes: 15, growGiB: 0.05, needs: ["units"], what: "CLI smoke: project, task, generic PTY agent, detach, reattach, kill the UI, survival" },
  { name: "app-xvfb", capMinutes: 60, growGiB: 3.0, needs: ["build", "units"], what: "Tauri deb bundle, apt install it, launch headless under Xvfb with WebKitGTK" },
];

export const TIERS = {
  // The first night (2026-12-02): provisioning and an install run only.
  install: ["provision", "sync", "toolchain", "build", "install", "units"],
  full: STEPS.map((step) => step.name),
};

export function stepNamed(name) {
  const step = STEPS.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`unknown step ${name}; steps are ${STEPS.map((s) => s.name).join(", ")}`);
  return step;
}

/** Steps to run, in harness order, from --tier or --only (comma list). */
export function selectSteps({ tier = "full", only = null } = {}) {
  if (only) {
    const wanted = new Set(only.split(",").map((name) => stepNamed(name.trim()).name));
    return STEPS.filter((step) => wanted.has(step.name)).map((step) => step.name);
  }
  if (!Object.hasOwn(TIERS, tier)) throw new Error(`unknown tier ${tier}; tiers are ${Object.keys(TIERS).join(", ")}`);
  return [...TIERS[tier]];
}

export function isNight(date = new Date(), window = NIGHT) {
  const hour = date.getHours();
  return hour >= window.startHour || hour < window.endHour;
}

/**
 * Whether a step may start: inside the night window, and with enough host
 * disk that its worst-case growth still leaves the reserve.
 */
export function startCheck(step, { now = new Date(), freeBytes, reserveBytes = HOST_RESERVE_BYTES } = {}) {
  if (!isNight(now)) return { ok: false, reason: `outside the night window (${NIGHT.startHour}:00 to 0${NIGHT.endHour}:00 local); now ${now.toTimeString().slice(0, 5)}` };
  const need = reserveBytes + step.growGiB * GIB;
  if (freeBytes < need) return { ok: false, reason: `host disk guard: ${gib(freeBytes)} GiB free, step needs ${gib(need)} GiB (${step.growGiB} GiB growth + ${gib(reserveBytes)} GiB reserve)` };
  return { ok: true, reason: null };
}

/** Why a step is blocked by an earlier one, or null when its inputs passed. */
export function blockedBy(step, statuses) {
  const missing = step.needs.filter((need) => statuses[need] !== "pass");
  return missing.length ? `needs ${missing.map((need) => `${need} (${statuses[need] ?? "not run"})`).join(", ")}` : null;
}

/**
 * Why `holder` may not use the VM now, or null. A hold names who keeps the VM, why, and until when; it
 * ends by itself. A hold that cannot be read counts as held, because a run replaces what is in the VM.
 */
export function heldReason(hold, { holder = null, now = new Date() } = {}) {
  if (hold === null) return null;
  const until = new Date(hold.until);
  if (typeof hold.holder !== "string" || hold.holder === "" || Number.isNaN(until.getTime())) return "the hold file cannot be read, so the VM counts as held";
  if (now >= until || hold.holder === holder) return null;
  return `${hold.holder} holds the VM until ${until.toLocaleString("sv-SE").slice(0, 16)}: ${hold.why ?? "no reason given"}. Nothing was started; runs after that time work as usual`;
}

export function expectedEnd(start, step) {
  return new Date(start.getTime() + step.capMinutes * 60_000);
}

export function gib(bytes) {
  return (bytes / GIB).toFixed(1);
}

export function runIdFor(sha, now = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${day}-${sha.slice(0, 7)}-${time}`;
}

/** Overall verdict: pass only when every selected step passed. */
export function verdict(run) {
  const rows = run.selected.map((name) => run.steps[name]?.status ?? "not-run");
  if (rows.every((status) => status === "pass")) return "pass";
  if (rows.some((status) => status === "fail" || status === "timeout" || status === "disk-guard")) return "fail";
  return "incomplete";
}

/**
 * The committed result (benchmarks/result-schema v1, like ci-local): step
 * wall times as measurements, pass/fail per step in labels. `system` is
 * collectSystemInfo() as the guest reported it.
 */
export function resultFile(run, system) {
  const measurements = run.selected
    .filter((name) => typeof run.steps[name]?.seconds === "number")
    .map((name) => ({ name, unit: "s", samples: [Number(run.steps[name].seconds.toFixed(3))] }));
  const labels = {
    result: verdict(run),
    runId: run.runId,
    vm: `${INSTANCE} (Lima ${run.limaVersion ?? "unknown"}, vz)`,
    image: run.image ?? "unknown",
    x64: "untested (arm64 host; emulation not used)",
    hostFreeGiBStart: String(run.hostFreeGiBStart ?? "unknown"),
    hostFreeGiBEnd: String(run.hostFreeGiBEnd ?? "unknown"),
  };
  for (const name of run.selected) labels[`step.${name}`] = run.steps[name]?.status ?? "not-run";
  return {
    ...system,
    suite: "linux-vm",
    commit: run.sha,
    recordedAt: run.finishedAt ?? new Date().toISOString(),
    platform: { ...system.platform, lane: LANE, proxyFor: null },
    variance: { method: "none", sampleCount: 1, value: null },
    measurements: [{ name: "total", unit: "s", samples: [Number(measurements.reduce((sum, row) => sum + row.samples[0], 0).toFixed(3))] }, ...measurements],
    labels,
  };
}
