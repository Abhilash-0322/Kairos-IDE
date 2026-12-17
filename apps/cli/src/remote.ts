// `kairos remote ...` (KAI-094 strategy section 4.4; M12): remote access status, the switch,
// pairing, and the device list. Settings and device changes are journaled mutations with
// receipts like every other CLI command. `pair` is the exception: its answer holds a one-time
// code, which must never reach the journal on disk, and a retry could not show it again
// anyway, so it goes straight to kairosd and a lost answer means "run pair again".
import { uuidv7 } from "@kairos/storage";
import { type Parsed, UsageError } from "./args.js";
import type { Connection } from "./connect.js";
import type { Endpoint } from "./endpoint.js";
import { EXIT, type ExitCode } from "./errors.js";
import { type Io, printResult } from "./render.js";
import { runMutation, type RunOptions } from "./runner.js";

export const REMOTE_USAGE = `  kairos remote status [--json]
  kairos remote enable [--port 8443] [--keep-awake]
  kairos remote disable
  kairos remote pair [--access observe|respond|operate (default operate)] [--project <project_id>]... [--no-wait]
  kairos remote devices [--all] [--json]
  kairos remote revoke <device-id> [--reason <text>]
  kairos remote rename <device-id> <label>`;

export interface RemoteDeps {
  parse(argv: string[], extra: { value?: readonly string[]; boolean?: readonly string[]; repeat?: readonly string[] }): Parsed;
  endpointOf(args: Parsed): Endpoint;
  runOptions(args: Parsed, endpoint: Endpoint): RunOptions;
  query<T>(endpoint: Endpoint, io: Io, work: (c: Connection) => Promise<T>): Promise<T | ExitCode>;
  mutationFlags: readonly string[];
  /** For tests: replaces real sleeping while `pair` waits. */
  sleep?: (ms: number) => Promise<void>;
  /** For tests and Ctrl-C: aborts a waiting `pair`, which then cancels its offer. */
  signal?: AbortSignal;
}

type Check = { id: string; state: string; summary: string; fix: { kind: string; label: string; value: string } | null };
type Device = { device_id: string; label: string; access: string; project_scope: "all" | string[]; tailscale_login: string | null; last_seen_at: string | null; revoked_at: string | null; connected: boolean };

const MARK: Record<string, string> = { ok: "ok  ", fail: "FAIL", pending: "... ", skipped: "--  " };

/** The status lines: the saved switch and live line first (they never disagree silently), then the checklist. */
export function statusLines(s: Record<string, unknown>): string[] {
  const enabled = s["enabled"] === true;
  const checks = (s["checks"] as Check[] | undefined) ?? [];
  const failed = checks.find((c) => c.state === "fail");
  const live = !enabled ? "Off" : s["phase"] === "on" ? `On · ${String(s["url"])}` : failed ? `On, but not reachable: ${failed.summary}` : `On, ${String(s["phase"])}`;
  const lines = [
    `remote      ${live}`,
    `port        ${String(s["https_port"])}${s["keep_awake"] === true ? "  keep-awake on" : ""}${s["owner_only"] === false ? "  others on the tailnet allowed" : ""}`,
    `owner       ${String(s["owner_login"] ?? "unknown")}`,
    `connected   ${String(s["active_connections"])}`,
  ];
  for (const c of checks) {
    lines.push(`  ${MARK[c.state] ?? c.state} ${c.id.padEnd(19)} ${c.summary}`);
    if (c.state === "fail" && c.fix !== null) lines.push(`       fix: ${c.fix.kind === "copy_command" ? "run " : ""}${c.fix.value}`);
  }
  return lines;
}

const scopeText = (scope: "all" | string[]) => (scope === "all" ? "all projects" : `${scope.length} project${scope.length === 1 ? "" : "s"}`);

export function deviceLines(devices: Device[]): string[] {
  if (devices.length === 0) return ["no paired devices"];
  return devices.map((d) => [
    d.device_id, d.label, d.access, scopeText(d.project_scope), d.tailscale_login ?? "-",
    d.revoked_at !== null ? `revoked ${d.revoked_at}` : d.connected ? "connected" : `last seen ${d.last_seen_at ?? "never"}`,
  ].join("  "));
}

/** Result lines for remote mutations (also `kairos retry`). */
export function remoteLines(type: string, b: Record<string, unknown>): string[] {
  if (type === "remote.configure") return statusLines(b);
  if (type === "device.revoke" || type === "device.update") return deviceLines([b as unknown as Device]);
  if (type === "device.pair_cancel") return [`offer       ${String(b["offer_id"])} ${String(b["state"])}`];
  return [];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits for the offer to leave `open`: a new device means paired; otherwise it expired, burned, or was cancelled. */
async function waitForPairing(c: Connection, offerId: string, before: Set<string>, io: Io, deps: RemoteDeps, json: boolean): Promise<ExitCode> {
  const pause = deps.sleep ?? sleep;
  for (;;) {
    if (deps.signal?.aborted) {
      await c.call("device.pair_cancel", { command_id: uuidv7(), offer_id: offerId }).catch(() => null);
      io.err("pairing cancelled\n");
      return EXIT.failed;
    }
    const list = await c.call("device.list", {});
    const open = (list["offers"] as { offer_id: string }[]).some((o) => o.offer_id === offerId);
    if (!open) {
      const added = (list["devices"] as Device[]).find((d) => !before.has(d.device_id));
      if (added === undefined) {
        if (json) io.out(`${JSON.stringify({ offer_id: offerId, paired: null })}\n`);
        io.err("Code expired. Make a new one with: kairos remote pair\n");
        return EXIT.failed;
      }
      if (json) io.out(`${JSON.stringify({ offer_id: offerId, paired: added })}\n`);
      else io.out(`Paired ${added.label} (access ${added.access}, ${scopeText(added.project_scope)})\n`);
      return EXIT.ok;
    }
    await pause(1_000);
  }
}

export async function remoteCommand(verb: string | undefined, argv: string[], io: Io, deps: RemoteDeps): Promise<ExitCode> {
  if (verb === "status") {
    const args = deps.parse(argv, {});
    if (args.positionals.length || args.rest.length) throw new UsageError("remote status takes flags only");
    const body = await deps.query(deps.endpointOf(args), io, (c) => c.call("remote.status", {}));
    if (typeof body === "number") return body;
    io.out(args.has("json") ? `${JSON.stringify(body)}\n` : `${statusLines(body).join("\n")}\n`);
    return EXIT.ok;
  }
  if (verb === "enable" || verb === "disable") {
    const args = deps.parse(argv, { value: [...(verb === "enable" ? ["port"] : []), ...deps.mutationFlags], boolean: verb === "enable" ? ["keep-awake"] : [] });
    if (args.positionals.length || args.rest.length) throw new UsageError(`remote ${verb} takes flags only`);
    const body: Record<string, unknown> = { enabled: verb === "enable" };
    if (args.has("port")) {
      const port = Number(args.value("port"));
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UsageError("--port must be 1 to 65535");
      body["https_port"] = port;
    }
    if (args.has("keep-awake")) body["keep_awake"] = true;
    const endpoint = deps.endpointOf(args);
    return printResult(io, await runMutation("remote.configure", body, deps.runOptions(args, endpoint)), args.has("json"), (b) => remoteLines("remote.configure", b));
  }
  if (verb === "pair") {
    const args = deps.parse(argv, { value: ["access"], boolean: ["no-wait"], repeat: ["project"] });
    if (args.positionals.length || args.rest.length) throw new UsageError("remote pair takes flags only");
    const access = args.value("access") ?? "operate"; // the maintainer 2026-12-07 (KAI-159): phones pair at operate by default
    if (!["observe", "respond", "operate"].includes(access)) throw new UsageError("--access must be observe, respond, or operate");
    const projects = args.values("project");
    const body = { command_id: uuidv7(), access, project_scope: projects.length === 0 ? "all" : projects };
    const json = args.has("json");
    const code = await deps.query(deps.endpointOf(args), io, async (c) => {
      const before = new Set(((await c.call("device.list", {}))["devices"] as Device[]).map((d) => d.device_id));
      const offer = await c.call("device.pair_begin", body);
      if (json) io.out(`${JSON.stringify({ offer_id: offer["offer_id"], code: offer["code"], pair_url: offer["pair_url"], expires_at: offer["expires_at"] })}\n`);
      else {
        io.out([
          `Open on your phone: ${String(offer["pair_url"])}`,
          `Code:               ${String(offer["code"])}`,
          `Expires:            ${String(offer["expires_at"])} (10 minutes)`,
          "Your phone must be signed in to the same Tailscale account.",
        ].join("\n") + "\n");
      }
      if (args.has("no-wait")) return EXIT.ok;
      if (!json) io.out("Waiting for your device… (Ctrl-C cancels the code)\n");
      // Ctrl-C cancels the offer, like closing the desktop's pairing modal (strategy section 4.2).
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.once("SIGINT", interrupt);
      try {
        return await waitForPairing(c, String(offer["offer_id"]), before, io, { ...deps, signal: deps.signal ?? controller.signal }, json);
      } finally {
        process.off("SIGINT", interrupt);
      }
    });
    return code;
  }
  if (verb === "devices") {
    const args = deps.parse(argv, { boolean: ["all"] });
    if (args.positionals.length || args.rest.length) throw new UsageError("remote devices takes flags only");
    const body = await deps.query(deps.endpointOf(args), io, (c) => c.call("device.list", args.has("all") ? { include_revoked: true } : {}));
    if (typeof body === "number") return body;
    io.out(args.has("json") ? `${JSON.stringify(body)}\n` : `${deviceLines(body["devices"] as Device[]).join("\n")}\n`);
    return EXIT.ok;
  }
  if (verb === "revoke" || verb === "rename") {
    const args = deps.parse(argv, { value: [...(verb === "revoke" ? ["reason"] : []), ...deps.mutationFlags] });
    const want = verb === "revoke" ? 1 : 2;
    if (args.positionals.length !== want || args.rest.length) throw new UsageError(verb === "revoke" ? "remote revoke needs exactly one device-id" : "remote rename needs a device-id and a label");
    const body: Record<string, unknown> = { device_id: args.positionals[0] };
    if (verb === "revoke" && args.has("reason")) body["reason"] = args.value("reason");
    if (verb === "rename") body["label"] = args.positionals[1];
    const type = verb === "revoke" ? "device.revoke" : "device.update";
    const endpoint = deps.endpointOf(args);
    return printResult(io, await runMutation(type, body, deps.runOptions(args, endpoint)), args.has("json"), (b) => remoteLines(type, b));
  }
  throw new UsageError(`unknown remote command ${verb ?? "(none)"}`);
}
