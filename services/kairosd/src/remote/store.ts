// M12's device store in kairosd (KAI-094 strategy section 6.2): receipted P3 mutations over
// remote/store-module.ts, with the same command_id rules as setup (M4 section 7: receipt replay,
// E_IDEMPOTENCY_CONFLICT, E_COMMAND_EXPIRED), and the views KSP sends.
import { kspError } from "@kairos/ksp/ksp";
import { STORAGE_CODES, UUID_V7, type ApplyOutcome, type CommandMeta, type CommandOutcome } from "@kairos/storage";
import { failWith } from "../ksp/handlers.js";
import { receipted, type Receipt } from "../ksp/receipted.js";
import { codeHash, newPairingCode, normalizeCode } from "./crypto.js";
import { deviceOf, settingsOf, type Access, type DeviceRecord, type ProjectScope, type Settings } from "./views.js";
import type { DeviceRow, OfferRow, PairOutcome, SettingsRow } from "./store-module.js";

export { deviceOf, deviceView, settingsOf, type Access, type DeviceRecord, type DeviceView, type ProjectScope, type Settings } from "./views.js";

export const REMOTE_STORE_MODULE = new URL("./store-module.js", import.meta.url).href;
/** Strategy section 2 decision 4 and section 5: a pairing code lives 10 minutes. */
export const OFFER_TTL_MS = 10 * 60_000;

export interface RemoteStorage {
  command(name: string, args: unknown, meta: CommandMeta): Promise<CommandOutcome>;
  apply(name: string, args: unknown): Promise<ApplyOutcome>;
  query<T = unknown>(name: string, params?: unknown): Promise<T>;
}

const reject = (message: string): never => failWith(kspError("E_INVALID_ARGUMENT", message));

function scopeOf(value: unknown): ProjectScope {
  if (value === "all") return "all";
  if (Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string" && UUID_V7.test(id))) return [...new Set(value as string[])].sort();
  return reject('project_scope must be "all" or a non-empty list of project UUIDv7s');
}

export type PairBeginResult = { offer_id: string; code: string; pair_url: string; expires_at: string; receipt: Receipt };

export class RemoteStore {
  readonly #storage: RemoteStorage;
  readonly #environmentId: string;
  readonly #now: () => number;
  readonly #offerTtlMs: number;

  constructor(storage: RemoteStorage, options: { environmentId: string; now?: () => number; offerTtlMs?: number }) {
    this.#storage = storage;
    this.#environmentId = options.environmentId;
    this.#now = options.now ?? Date.now;
    this.#offerTtlMs = options.offerTtlMs ?? OFFER_TTL_MS;
  }

  async settings(): Promise<Settings> {
    return settingsOf(await this.#storage.query<SettingsRow>("remote.settings"));
  }

  async device(deviceId: string): Promise<DeviceRecord | null> {
    const row = await this.#storage.query<DeviceRow | null>("device.get", { device_id: deviceId });
    return row === null ? null : deviceOf(row);
  }

  async list(includeRevoked: boolean): Promise<{ devices: DeviceRecord[]; offers: { offer_id: string; access: Access; project_scope: ProjectScope; expires_at: string; state: string }[] }> {
    const { devices, offers } = await this.#storage.query<{ devices: DeviceRow[]; offers: Pick<OfferRow, "offer_id" | "access" | "project_scope" | "expires_at" | "state">[] }>("device.list", { include_revoked: includeRevoked });
    return {
      devices: devices.map(deviceOf),
      offers: offers.map((o) => ({ offer_id: o.offer_id, access: o.access as Access, project_scope: JSON.parse(o.project_scope) as ProjectScope, expires_at: o.expires_at, state: o.state })),
    };
  }

  #receipted<T>(type: string, raw: Record<string, unknown>, fields: readonly string[], role: string, args: (body: Record<string, unknown>) => Record<string, unknown>): Promise<{ result: T; receipt: Receipt }> {
    return receipted<T>(this.#storage, { type, handler: type, raw, fields, role, args, receiptQuery: "remote.receipt", now: this.#now, codes: STORAGE_CODES });
  }

  async configure(body: Record<string, unknown>, role: string): Promise<{ settings: Settings; receipt: Receipt }> {
    const { result, receipt } = await this.#receipted<SettingsRow>("remote.configure", body, ["enabled", "https_port", "keep_awake", "owner_only", "ack_ct_notice"], role,
      (b) => ({ ...b, environment_id: this.#environmentId }));
    return { settings: settingsOf(result), receipt };
  }

  /**
   * The code exists only in this response. Its receipt stores the offer ID and expiry, so a retry
   * with the same command_id cannot show the code again: it answers E_PAIRING_INVALID naming the
   * offer, and the caller cancels it and begins a new pairing.
   */
  async pairBegin(body: Record<string, unknown>, role: string, pairOrigin: string): Promise<PairBeginResult> {
    if (body["access"] !== "observe" && body["access"] !== "respond" && body["access"] !== "operate") return reject("access must be observe, respond, or operate");
    const scope = scopeOf(body["project_scope"]);
    const code = newPairingCode();
    const { result, receipt } = await this.#receipted<{ offer_id: string; expires_at: string }>("device.pair_begin", { ...body, project_scope: scope }, ["access", "project_scope"], role,
      (b) => ({ ...b, code_hash: codeHash(normalizeCode(code)!), ttl_ms: this.#offerTtlMs }));
    if (receipt.replayed) {
      return failWith(kspError("E_PAIRING_INVALID", "this pairing code was shown once and is not stored; cancel the offer and begin a new pairing", { offer_id: result.offer_id }));
    }
    return { offer_id: result.offer_id, code, pair_url: `${pairOrigin}/pair#c=${code}`, expires_at: result.expires_at, receipt };
  }

  async pairCancel(body: Record<string, unknown>, role: string): Promise<{ offer_id: string; state: string; receipt: Receipt }> {
    const { result, receipt } = await this.#receipted<{ offer_id: string; state: string }>("device.pair_cancel", body, ["offer_id"], role, (b) => b);
    return { ...result, receipt };
  }

  async update(body: Record<string, unknown>, role: string): Promise<{ device: DeviceRecord; receipt: Receipt }> {
    const normalized = body["project_scope"] === undefined ? body : { ...body, project_scope: scopeOf(body["project_scope"]) };
    const { result, receipt } = await this.#receipted<DeviceRow>("device.update", normalized, ["device_id", "label", "access", "project_scope"], role, (b) => b);
    return { device: deviceOf(result), receipt };
  }

  async revoke(body: Record<string, unknown>, role: string): Promise<{ device: DeviceRecord; receipt: Receipt }> {
    const { result, receipt } = await this.#receipted<DeviceRow>("device.revoke", body, ["device_id", "reason"], role, (b) => b);
    return { device: deviceOf(result), receipt };
  }

  /** POST /api/pair, after the gateway's filters and rate limits. */
  async pairComplete(input: { code: string; public_key_jwk: string; key_thumbprint: string; label: string; tailscale_login: string | null; tailscale_node: string | null }): Promise<PairOutcome> {
    const normalized = normalizeCode(input.code);
    if (normalized === null) return { outcome: "invalid", reason: "that is not a pairing code" };
    const { code: _code, ...rest } = input;
    return (await this.#storage.apply("device.pair_complete", { ...rest, code_hash: codeHash(normalized) })).result as PairOutcome;
  }

  async touch(deviceId: string): Promise<void> {
    await this.#storage.apply("device.touch", { device_id: deviceId });
  }

  async sweep(idleMs?: number): Promise<{ expired_offers: string[]; revoked_devices: string[] }> {
    return (await this.#storage.apply("remote.sweep", idleMs === undefined ? {} : { idle_ms: idleMs })).result as { expired_offers: string[]; revoked_devices: string[] };
  }
}
