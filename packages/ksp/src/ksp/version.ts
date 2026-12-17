// KSP v1 version, capabilities, and limits (M4 sections 2, 5.3, and 8.1).
import { LIMITS as PTY_LIMITS } from "../pty/limits.js";

export const PROTOCOL = Object.freeze({ major: 1, minor: 0 });

/** v1.0 defines exactly these two capabilities (M4 section 5.3). */
export const CAPABILITIES = Object.freeze(["terminal.stream", "event.push"] as const);
export type CapabilityName = (typeof CAPABILITIES)[number];

/** The limits `hello` sends (M4 section 8.1, "Sent: Yes"). */
export const SENT_LIMITS = Object.freeze({
  max_control_body: PTY_LIMITS.max_control_body,
  max_binary_body: PTY_LIMITS.max_binary_body,
  client_window: 2_097_152,
  max_requests_in_flight: 32,
  max_list_limit: 500,
  max_subscriptions: 64,
  max_input_payload: 65_536,
});

/** Every M4 section 8.1 limit, including the ones that bind kairosd only. */
export const KSP_LIMITS = Object.freeze({
  ...SENT_LIMITS,
  max_connections: 64,
  hello_timeout_ms: 2_000,
  socket_send_budget: 262_144,
  control_reserve: 262_144,
  event_queue_max: 1_024,
  command_id_max_age_ms: 7 * 24 * 3_600_000,
  receipt_retention_ms: 30 * 24 * 3_600_000,
  in_progress_wait_ms: 30_000,
  max_output_payload: 65_536,
  max_snapshot_chunk: 262_144,
});

/** The compatibility core (M4 section 5.4): served in `readonly` across every future major. */
export const COMPATIBILITY_CORE = Object.freeze(["hello", "session.list", "project.list", "task.get", "agent.get"] as const);

/** The effective minor is the lower of the two (M4 section 5.3). */
export function effectiveMinor(clientMinor: number, daemonMinor: number = PROTOCOL.minor): number {
  return Math.min(clientMinor, daemonMinor);
}

/** The accepted capability set: the intersection with the strings v1 knows; unknown strings are ignored. */
export function negotiateCapabilities(requested: readonly string[]): CapabilityName[] {
  const wanted = new Set(requested);
  return CAPABILITIES.filter((name) => wanted.has(name));
}

export type MajorMismatch = {
  daemon: { major: number; minor: number };
  client: { major: number; minor: number };
  action: "update_client" | "restart_daemon";
  guidance: string;
};

/**
 * M4 section 5.4 details. `update_client` when the client's major is lower,
 * `restart_daemon` when it is higher (a newer app staged a newer daemon).
 */
export function majorMismatch(client: { major: number; minor: number }, clientName: string, stagedDaemon: string | null = null): MajorMismatch {
  const daemon = { major: PROTOCOL.major, minor: PROTOCOL.minor };
  if (client.major < daemon.major) {
    return {
      daemon,
      client: { major: client.major, minor: client.minor },
      action: "update_client",
      guidance: `Upgrade ${clientName} to a build that speaks KSP ${daemon.major}.x; this kairosd speaks ${daemon.major}.${daemon.minor}. Reads still work; every change is refused until then.`,
    };
  }
  return {
    daemon,
    client: { major: client.major, minor: client.minor },
    action: "restart_daemon",
    guidance: `${clientName} speaks KSP ${client.major}.x, newer than this kairosd (${daemon.major}.${daemon.minor}). Upgrade by restarting kairosd onto the newer staged build (${stagedDaemon ?? "none is staged; install the matching Kairos release"}). Reads still work; every change is refused until then.`,
  };
}
