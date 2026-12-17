// KAI-118, M20 device delivery in kairosd. KSP: `notification.claim` (the app's OS channel claims a
// record before it shows a banner) and `notification.report` (the outcome receipt). Both are
// receipted Mutations for roles desktop and cli. The daemon's own channels, email and iMessage,
// run in NotificationDispatcher and claim through the same storage handler.
import { channelsForClass, readNotifySettings, type NotifySettings } from "@kairos/domain/notifications";
import { escalationNotice, orchestratorHolds, orchestratorHoldSettings, type QChatEscalation } from "@kairos/domain/qchat";
import { kspError } from "@kairos/ksp/ksp";
import { readSettingsObject } from "../core-agents/settings.js";
import { failWith, type HandlerRegistry } from "../ksp/handlers.js";
import type { StorageCodeMap } from "../ksp/identity.js";
import { receipted, type ReceiptedStorage } from "../ksp/receipted.js";
import { DAEMON_CHANNELS, NotificationDispatcher, type ChannelSender, type DaemonChannel, type DispatchStorage } from "./dispatcher.js";
import { imessageSender } from "./imessage.js";
import { smtpSender } from "./smtp.js";

export { NotificationDispatcher, DAEMON_CHANNELS, type ChannelSender, type DispatchStorage, type OutboundMessage } from "./dispatcher.js";
export { buildMessage, encodeHeader, keychainPassword, smtpSender } from "./smtp.js";
export { IMESSAGE_SCRIPT, imessageArgs, imessageSender } from "./imessage.js";

export interface NotificationParts { storage: ReceiptedStorage; codes: StorageCodeMap }

const ROLES = new Set(["desktop", "cli"]);

export function registerNotifications(handlers: HandlerRegistry, ready: () => Promise<NotificationParts>): void {
  for (const [type, fields] of [["notification.claim", ["attention_id", "channel"]], ["notification.report", ["attention_id", "channel", "outcome", "detail"]]] as const) {
    handlers.register(type, async (request, body) => {
      if (request.readonly) return failWith(kspError("E_PROTOCOL_MAJOR", `${type} needs a compatible writable connection`));
      if (!ROLES.has(request.role)) return failWith(kspError("E_ROLE_FORBIDDEN", `only desktop and cli may call ${type}`));
      const { storage, codes } = await ready();
      const { result, receipt } = await receipted<Record<string, unknown>>(storage, { type, handler: type, raw: body, fields, role: request.role, codes });
      return { ...result, receipt };
    }, { serial: true });
  }
}

/** The notification settings in `<support>/settings.json`; a malformed file sends nothing. */
export function supportNotifySettings(support: string): () => NotifySettings {
  return () => {
    const settings = readNotifySettings(readSettingsObject(support));
    return settings;
  };
}

/** The daemon's dispatcher with the real channels: SMTP with the Keychain password, and Messages. */
export function startNotificationDispatcher(storage: DispatchStorage, support: string, trace: (event: string, fields: object) => void): NotificationDispatcher {
  const dispatcher = new NotificationDispatcher({
    storage,
    settings: supportNotifySettings(support),
    channels: { email: smtpSender(), imessage: imessageSender() },
    held: (record) => orchestratorHolds(record, orchestratorHoldSettings(readSettingsObject(support))),
    trace,
  });
  dispatcher.start().catch((error: unknown) => trace("notify.start_failed", { message: String((error as Error)?.message ?? error).slice(0, 300) }));
  return dispatcher;
}

/**
 * KAI-154: the QChat orchestrator's escalations on the daemon's channels, as the "Orchestrator needs
 * you" row enables them. They are not attention records, so nothing claims them: each escalation is
 * new once (the service updates a repeated one in place without notifying again). The desktop shows
 * the Mac banner itself.
 */
export async function sendEscalations(
  support: string,
  escalations: readonly QChatEscalation[],
  trace: (event: string, fields: object) => void,
  channels: Readonly<Record<DaemonChannel, ChannelSender>> = { email: smtpSender(), imessage: imessageSender() },
): Promise<void> {
  if (escalations.length === 0) return;
  let settings: NotifySettings;
  try { settings = supportNotifySettings(support)(); } catch { return; }
  const enabled = channelsForClass("orchestrator", settings).filter((c): c is DaemonChannel => (DAEMON_CHANNELS as readonly string[]).includes(c));
  if (enabled.length === 0) return;
  const notices = escalations.map((e) => escalationNotice(e));
  const subject = notices.length === 1 ? notices[0]!.title : `Orchestrator needs you on ${notices.length} items`;
  const text = notices.map((n) => (notices.length === 1 ? n.body : `${n.title}: ${n.body}`)).join("\n");
  for (const channel of enabled) {
    try {
      await channels[channel].send(settings, { subject, text: channel === "email" ? `${text}\n\nOpen QChat's Orchestrator in Kairos to answer.` : `${subject}\n${text}` });
      trace("qchat.escalation_sent", { channel, count: escalations.length });
    } catch (error) {
      trace("qchat.escalation_send_failed", { channel, message: String((error as Error)?.message ?? error).slice(0, 300) });
    }
  }
}
