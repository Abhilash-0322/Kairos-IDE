// KSP registration for the core agents (KAI-103): `settings.get` and `settings.update` (Focus Queue's
// Settings › Core agents, read and written by the desktop Settings sheet) and `prompt.record` (the
// prompt a New Task or New Agent sheet launched with, plus its Advanced features choice).
// Settings need no storage, so they answer in every daemon state; prompt.record waits for step 4.
import { kspError } from "@kairos/ksp/ksp";
import { failWith, KspFailure, type HandlerRegistry } from "../ksp/handlers.js";
import type { CoreAgents } from "./index.js";
import { readCoreSettings, SETTING_KEYS, updateCoreSettings } from "./settings.js";

function mapped(error: unknown): never {
  if (error instanceof KspFailure) throw error;
  const e = error as { code?: unknown; message?: string };
  if (typeof e.code === "string" && e.code.startsWith("E_")) return failWith(kspError(e.code as never, e.message ?? e.code));
  throw error;
}

const view = (support: string) => {
  const { malformed, ...settings } = readCoreSettings(support);
  return { settings, malformed };
};

/**
 * KAI-159 (the maintainer, 2026-12-07): the one setting a paired device may change (settings.update,
 * remote operate). Every other key, known or not, answers E_ACCESS_LEVEL from a device.
 */
export const REMOTE_WRITABLE_SETTINGS: readonly string[] = ["sessions.resume_after_restart"];

/**
 * What a paired device reads (settings.get, remote observe): the keys CoreSettings requires (so
 * the answer stays schema-valid) plus the ones it may change. Notification addresses, mail
 * server, permissions, QChat, and the rest stay on the Mac.
 */
export const REMOTE_READABLE_SETTINGS: readonly string[] = [
  "capture.enabled", "capture.store_user_prompts", "placement.enabled", "activity.enabled",
  "placement.provider", "placement.model", "placement.effort", "extraction.provider", "extraction.model", "extraction.effort",
  ...REMOTE_WRITABLE_SETTINGS,
];

const remoteView = (support: string) => {
  const { settings, malformed } = view(support);
  const narrowed = Object.fromEntries(Object.entries(settings).filter(([key]) => REMOTE_READABLE_SETTINGS.includes(key)));
  return { settings: narrowed, malformed };
};

export function registerCoreAgents(handlers: HandlerRegistry, support: string, agents: () => Promise<CoreAgents>): void {
  handlers.register("settings.get", async (request) => (request.role === "remote" ? remoteView(support) : view(support)));
  handlers.register("settings.update", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "settings.update requires a compatible writable connection"));
    const raw = body["changes"];
    // The KSP server already required operate for a device (messages.json remote_access); a device
    // also changes nothing but REMOTE_WRITABLE_SETTINGS, checked before unknown keys are dropped.
    if (request.role === "remote" && typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
      const refused = Object.keys(raw).filter((key) => !REMOTE_WRITABLE_SETTINGS.includes(key));
      if (refused.length > 0) return failWith(kspError("E_ACCESS_LEVEL", `a paired device may change only ${REMOTE_WRITABLE_SETTINGS.join(", ")}; refused: ${refused.join(", ")}`));
    }
    // M4-C12: unknown fields are ignored at every depth, so a key this build does not know is dropped.
    const changes = typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([key]) => (SETTING_KEYS as string[]).includes(key)))
      : null;
    if (changes === null || Object.keys(changes).length === 0) {
      return failWith(kspError("E_INVALID_ARGUMENT", "changes must name at least one known setting"));
    }
    try {
      updateCoreSettings(support, changes);
    } catch (error) { return mapped(error); }
    return request.role === "remote" ? remoteView(support) : view(support);
  });
  handlers.register("prompt.record", async (request, body) => {
    if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", "prompt.record requires a compatible writable connection"));
    // A paired phone (role remote, Respond and up; scoped by task in remote/scope.ts) records the
    // prompt of a task it created, so New Task names blank fields the same way there (KAI-094 round 2).
    if (request.role !== "desktop" && request.role !== "cli" && request.role !== "remote") return failWith(kspError("E_ROLE_FORBIDDEN", "only desktop, cli, and paired devices record a user's prompt"));
    try {
      return await (await agents()).record(body, request.role);
    } catch (error) { return mapped(error); }
  });
}
