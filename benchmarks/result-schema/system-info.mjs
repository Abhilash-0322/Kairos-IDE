#!/usr/bin/env node
// Emits one schema-valid result describing the machine it runs on.
// Unknown facts stay null or "unknown". The collector never guesses a value.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CURRENT_SCHEMA_VERSION, validateResult } from "./validate.mjs";

const FIXTURES = fileURLToPath(new URL("../fixtures", import.meta.url));

// Lanes that stand in for a release target they cannot run.
const PROXY_LANES = { "windows-2025": "windows-11-x64" };

const MAC_POWER_MODES = { 0: "automatic", 1: "low-power", 2: "high-power" };

function run(command, args) {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 30_000 }).trim();
  } catch {
    return null;
  }
}

function powershell(script) {
  return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

function readText(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return null;
  }
}

function commit() {
  const sha = process.env.GITHUB_SHA || run("git", ["rev-parse", "HEAD"]);
  if (!sha) {
    throw new Error("system-info needs a Git commit: set GITHUB_SHA or run inside a checkout");
  }
  return sha;
}

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : [path];
  });
}

// Hashes relative paths and bytes in sorted order, so the digest is OS-independent.
export function digestFixtures(dir = FIXTURES) {
  const hash = createHash("sha256");
  const files = listFiles(dir)
    .map((file) => ({ file, name: relative(dir, file).split(sep).join("/") }))
    .sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const { file, name } of files) {
    hash.update(`${name}\0`);
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
}

function macDisplay() {
  const report = run("system_profiler", ["SPDisplaysDataType", "-json"]);
  const gpus = report ? (JSON.parse(report).SPDisplaysDataType ?? []) : [];
  const displays = gpus.flatMap((gpu) => gpu.spdisplays_ndrvs ?? []);
  const main = displays.find((d) => d.spdisplays_main === "spdisplays_yes") ?? displays[0];
  const hz = /@\s*([\d.]+)\s*Hz/i.exec(main?._spdisplays_resolution ?? "");
  return { gpu: gpus[0]?.sppci_model ?? gpus[0]?._name ?? null, displayRefreshHz: hz ? Number(hz[1]) : null };
}

function windowsDisplay() {
  const report = powershell(
    "Get-CimInstance Win32_VideoController | Select-Object Name,CurrentRefreshRate | ConvertTo-Json -Compress",
  );
  const controllers = report ? [JSON.parse(report)].flat() : [];
  const active = controllers.find((c) => c.CurrentRefreshRate > 0) ?? controllers[0];
  return { gpu: active?.Name ?? null, displayRefreshHz: active?.CurrentRefreshRate || null };
}

function linuxDisplay() {
  const gpuLine = run("lspci", [])
    ?.split("\n")
    .find((line) => /VGA compatible|3D controller|Display controller/.test(line));
  const rate = /\s([\d.]+)\*/.exec(run("xrandr", ["--current"]) ?? "");
  return { gpu: gpuLine?.split(": ").slice(1).join(": ") || null, displayRefreshHz: rate ? Number(rate[1]) : null };
}

function hardwareModel() {
  if (process.platform === "darwin") {
    return run("sysctl", ["-n", "hw.model"]);
  }
  if (process.platform === "win32") {
    return powershell("(Get-CimInstance Win32_ComputerSystem).Model");
  }
  return readText("/sys/devices/virtual/dmi/id/product_name");
}

function display() {
  if (process.platform === "darwin") {
    return macDisplay();
  }
  return process.platform === "win32" ? windowsDisplay() : linuxDisplay();
}

function macPower() {
  const source = /Now drawing from '([^']+)'/.exec(run("pmset", ["-g", "ps"]) ?? "")?.[1];
  const mode = /^\s*(?:powermode|lowpowermode)\s+(\d)/m.exec(run("pmset", ["-g"]) ?? "")?.[1];
  return {
    source: source === "AC Power" ? "ac" : source === "Battery Power" ? "battery" : "unknown",
    profile: MAC_POWER_MODES[mode] ?? null,
  };
}

function windowsPower() {
  const status = powershell(
    "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus",
  );
  const scheme = /\(([^)]+)\)\s*$/.exec(run("powercfg", ["/getactivescheme"]) ?? "")?.[1];
  return { source: status === "Online" ? "ac" : status === "Offline" ? "battery" : "unknown", profile: scheme ?? null };
}

function linuxPower() {
  const root = "/sys/class/power_supply";
  const supplies = existsSync(root) ? readdirSync(root) : [];
  const read = (name, field) => readText(join(root, name, field));
  const mains = supplies.filter((name) => read(name, "type") === "Mains");
  const batteries = supplies.filter((name) => read(name, "type") === "Battery");
  let source = "unknown";
  if (mains.some((name) => read(name, "online") === "1")) {
    source = "ac";
  } else if (batteries.some((name) => read(name, "status") === "Discharging")) {
    source = "battery";
  } else if (mains.length > 0) {
    source = "battery";
  }
  return { source, profile: readText("/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor") };
}

function powerMode() {
  if (process.platform === "darwin") {
    return macPower();
  }
  return process.platform === "win32" ? windowsPower() : linuxPower();
}

export function collectSystemInfo({ suite = "system-info", commit: sha = commit(), fixtures = FIXTURES } = {}) {
  const lane = process.env.KAIROS_LANE || "local";
  const { gpu, displayRefreshHz } = display();
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    suite,
    commit: sha,
    recordedAt: new Date().toISOString(),
    platform: {
      os: process.platform,
      osVersion: `${os.version()} (${os.release()})`,
      arch: process.arch,
      lane,
      proxyFor: PROXY_LANES[lane] ?? null,
      runtime: { node: process.versions.node, electron: process.versions.electron ?? null },
    },
    hardware: {
      model: hardwareModel() || "unknown",
      cpu: os.cpus()[0]?.model.trim() || "unknown",
      logicalCores: os.availableParallelism(),
      memoryBytes: os.totalmem(),
      gpu,
      displayRefreshHz,
    },
    powerMode: powerMode(),
    fixtureDigest: digestFixtures(fixtures),
    variance: { method: "none", sampleCount: 1, value: null },
    measurements: [],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const info = collectSystemInfo();
  console.log(JSON.stringify(info, null, 2));
  if (process.argv.includes("--validate")) {
    const { valid, errors } = validateResult(info);
    if (!valid) {
      console.error(`system-info output failed validation:\n  ${errors.join("\n  ")}`);
      process.exit(1);
    }
  }
}
