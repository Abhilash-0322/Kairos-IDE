// macOS: two LaunchAgents in ~/Library/LaunchAgents (M13 section 6.1).
// The interface is described in index.mjs.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { rtNamedByArguments, servicePlist } from "../service-units.mjs";

function run(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 10_000 });
  return { code: result.error ? -1 : result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error ? result.error.message : ""}`.trim() };
}

/** ctx.system: { uid, launchctl(args) -> {code,out}, lint(file) -> {code,out} }; ctx.agentsDir replaces ~/Library/LaunchAgents. */
const systemOf = (ctx) => ({
  uid: ctx.system?.uid ?? process.getuid(),
  launchctl: ctx.system?.launchctl ?? ((args) => run("/bin/launchctl", args)),
  lint: ctx.system?.lint ?? ((file) => run("/usr/bin/plutil", ["-lint", file])),
});
const domain = (ctx) => `gui/${systemOf(ctx).uid}`;
const target = (unit, ctx) => `${domain(ctx)}/${ctx.labels[unit]}`;

export const available = () => ({ ok: true, reason: null });

export const file = (unit, ctx) => join(ctx.agentsDir ?? join(ctx.home ?? homedir(), "Library", "LaunchAgents"), `${ctx.labels[unit]}.plist`);

export const render = (unit, ctx) => servicePlist(unit, ctx.runtime, ctx.support, ctx.labels, { stable: ctx.stable ?? false });

export function install(unit, ctx, text = render(unit, ctx)) {
  const path = file(unit, ctx);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, text, { mode: 0o644 });
  const lint = systemOf(ctx).lint(temporary);
  if (lint.code !== 0) {
    rmSync(temporary, { force: true });
    throw new Error(`plutil rejected the ${unit} plist: ${lint.out}`);
  }
  renameSync(temporary, path);
  return path;
}

export function status(unit, ctx) {
  const printed = systemOf(ctx).launchctl(["print", target(unit, ctx)]);
  if (printed.code !== 0) return { loaded: false, pid: null, output: printed.out };
  const pid = /^\s*pid = (\d+)$/m.exec(printed.out);
  return { loaded: true, pid: pid ? Number(pid[1]) : null, output: printed.out };
}

export function start(unit, ctx) {
  const result = systemOf(ctx).launchctl(["bootstrap", domain(ctx), file(unit, ctx)]);
  if (result.code !== 0) throw new Error(`launchctl bootstrap ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

export function kick(unit, ctx) {
  const result = systemOf(ctx).launchctl(["kickstart", target(unit, ctx)]);
  if (result.code !== 0) throw new Error(`launchctl kickstart ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

// bootout returns before launchd has dropped the job; a caller that bootstraps the
// same label next must wait for status().loaded to be false (KAI-113).
export function stop(unit, ctx) {
  if (!status(unit, ctx).loaded) return;
  const result = systemOf(ctx).launchctl(["bootout", target(unit, ctx)]);
  if (result.code !== 0 && status(unit, ctx).loaded) throw new Error(`launchctl bootout ${ctx.labels[unit]} failed (${result.code}): ${result.out}`);
}

export function remove(unit, ctx) {
  const path = file(unit, ctx);
  if (existsSync(path)) rmSync(path, { force: true });
}

export function runtimeOf(text) {
  const array = /<key>ProgramArguments<\/key><array>(.*?)<\/array>/s.exec(text)?.[1];
  if (!array) return null;
  return rtNamedByArguments([...array.matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1].replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&")));
}
