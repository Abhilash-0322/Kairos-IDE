// The KSP v1 registry (M4 section 10): messages.json plus the schema files it
// references, loaded through the shared closed-subset validator. Role checks,
// class checks, capability checks, compatibility-core membership, and minor
// gating all read this one object. This file has no Node built-ins: it takes
// the documents already parsed, so the webview client can build one (M13
// section 9.3); ./registry.ts loads the shipped directory for Node callers.
import { SchemaValidator, type SchemaDocuments, type Violation } from "../schema-validator.js";
import { ERROR_DETAILS_REF } from "./errors.js";
import { COMPATIBILITY_CORE, PROTOCOL } from "./version.js";

export type MessageClass = "Handshake" | "Query" | "Mutation" | "Control" | "Telemetry" | "Stream" | "Event";
/**
 * `remote` is accepted only on a gateway connection (M12); it is never in a row's `roles` or messages.json `roles`.
 * `peer` (M21 section 6) is another Mac of the user's peer set on a gateway connection; a row is open
 * to it only when the row says `"peer": true`, and it too is never listed in `roles`.
 */
export type Role = "desktop" | "cli" | "hook" | "remote" | "peer";
export type TokenKind = "hook" | "report";
/** M12 device access levels, lowest first (KAI-094 strategy section 2 decision 6). */
export const REMOTE_ACCESS_LEVELS = Object.freeze(["observe", "respond", "operate"] as const);
export type RemoteAccessLevel = (typeof REMOTE_ACCESS_LEVELS)[number];

/** Whether a device at `level` may use a row whose `remote_access` is `needed` (null: never remote). */
export function remoteAccessAllows(level: RemoteAccessLevel, needed: RemoteAccessLevel | null): boolean {
  return needed !== null && REMOTE_ACCESS_LEVELS.indexOf(level) >= REMOTE_ACCESS_LEVELS.indexOf(needed);
}

export type RegistryRow = {
  type: string;
  variant: { field: string; value: unknown } | null;
  group: string;
  kind: "req" | "evt" | "binary";
  class: MessageClass;
  roles: Role[];
  hook_tokens: TokenKind[];
  since_minor: number;
  capability: string | null;
  core: boolean;
  phase: string;
  request: string | null;
  response: string | null;
  event: string | null;
  /** M12: the lowest device access level that may use this row on a remote connection; null means never remote. */
  remote_access: RemoteAccessLevel | null;
  direction?: "to_client" | "to_daemon";
  /**
   * Outline 2.3 freeze option A: a row that may still change in a v1 minor (with a CHANGELOG line)
   * after the freeze. The text says until when. Absent on every frozen row.
   */
  provisional?: string;
  /**
   * M21 section 6 (KAI-193): true when an approved peer Mac (role `peer`, on a gateway connection)
   * may send this request or receive this event. Absent means never. Only sync.* and owner.* rows
   * (PEER_CALLABLE) and rows a phone may already call (remote_access not null; M21 section 8: an
   * agent on another Mac is driven with the phone's rows, which its owner enforces) may say so.
   * Remote, device and peer-set administration never does: those rows are never remote either.
   */
  peer?: boolean;
};

/** M21 section 6: the namespaces a peer-callable row may belong to (sync.* includes sync.files.* and sync.blob.get). */
export const PEER_CALLABLE = /^(sync|owner)\./;

/**
 * Every field a messages.json row may carry. A row with any other field fails the parity check, so a
 * misspelled marker (such as "peer_callable" for "peer") cannot be silently ignored (KAI-193).
 */
export const ROW_FIELDS: readonly string[] = Object.freeze([
  "type", "variant", "group", "kind", "class", "roles", "hook_tokens", "since_minor", "capability", "core", "phase",
  "request", "response", "event", "remote_access", "direction", "provisional", "peer",
]);

/** The acknowledged label append is deliberately not a general receipt bypass. */
const CONTROL_TYPE = "status.feedback";
const CONTROL_REQUEST = "analytics.schema.json#/$defs/status.feedback.request";
const CONTROL_RESPONSE = "analytics.schema.json#/$defs/status.feedback.response";

/** This narrow class admits object content for strict analytics validation and sends no known response fields. */
function isOpenObjectOnly(node: unknown): boolean {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return false;
  const schema = node as Record<string, unknown>;
  if (schema["type"] !== "object") return false;
  if (Object.keys(schema).some((key) => !["type", "properties", "required", "additionalProperties", "$comment", "title", "description"].includes(key))) return false;
  const properties = schema["properties"];
  if (properties !== undefined && (typeof properties !== "object" || properties === null || Array.isArray(properties) || Object.keys(properties).length !== 0)) return false;
  const required = schema["required"];
  if (required !== undefined && (!Array.isArray(required) || required.length !== 0)) return false;
  return schema["additionalProperties"] === undefined || schema["additionalProperties"] === true;
}

/** Rows a remote connection may never send, whatever its level (KAI-193: peer-set administration too). */
const REMOTE_ADMIN = /^(remote|device|peer)\./;

export type MessagesFile = { protocol: { major: number; minor: number }; capabilities: string[]; roles: string[]; messages: RegistryRow[] };

/** Everything a registry loads: `messages.json` and the schema files by name. */
export type KspRegistryDocuments = { messages: MessagesFile; schemas: SchemaDocuments };

export type Direction = "request" | "response" | "event";

export class KspRegistryCore {
  readonly schemas: SchemaValidator;
  readonly rows: readonly RegistryRow[];
  readonly capabilities: readonly string[];
  readonly roles: readonly string[];
  private readonly byType = new Map<string, RegistryRow[]>();
  /** Off only in M4-C2's negative control, which proves the invalid-fixture test can fail. */
  private readonly enabled: boolean;

  constructor(documents: KspRegistryDocuments, { validate = true }: { validate?: boolean } = {}, schemas?: SchemaValidator) {
    this.enabled = validate;
    this.schemas = schemas ?? new SchemaValidator(documents.schemas);
    const file = documents.messages;
    if (file.protocol.major !== PROTOCOL.major || file.protocol.minor !== PROTOCOL.minor) {
      throw new Error(`messages.json is for KSP ${file.protocol.major}.${file.protocol.minor}, the code is ${PROTOCOL.major}.${PROTOCOL.minor}`);
    }
    this.rows = Object.freeze(file.messages);
    this.capabilities = Object.freeze(file.capabilities);
    this.roles = Object.freeze(file.roles);
    for (const row of file.messages) {
      const list = this.byType.get(row.type) ?? [];
      list.push(row);
      this.byType.set(row.type, list);
    }
    const problems = this.problems();
    if (problems.length > 0) {
      throw new Error(`KSP registry is inconsistent:\n${problems.join("\n")}`);
    }
  }

  /** Every way the registry and its schemas disagree (M4-C3). Empty means consistent. */
  problems(): string[] {
    const out: string[] = [];
    const core = new Set<string>(COMPATIBILITY_CORE);
    for (const row of this.rows) {
      const refs: [string, string | null][] = [
        ["request", row.request],
        ["response", row.response],
        ["event", row.event],
      ];
      if (row.kind === "req" && (row.request === null || row.response === null)) out.push(`${row.type}: a request row needs request and response schemas`);
      if (row.kind === "evt" && row.event === null) out.push(`${row.type}: an event row needs an event schema`);
      for (const [name, ref] of refs) {
        if (ref !== null && !this.schemas.has(ref)) out.push(`${row.type}: ${name} schema ${ref} does not resolve`);
      }
      for (const field of Object.keys(row)) if (!ROW_FIELDS.includes(field)) out.push(`${row.type}: unknown row field "${field}"`);
      if (row.core !== core.has(row.type)) out.push(`${row.type}: core flag disagrees with the M4 section 5.4 compatibility core`);
      if (row.capability !== null && !this.capabilities.includes(row.capability)) out.push(`${row.type}: unknown capability ${row.capability}`);
      for (const role of row.roles) if (!this.roles.includes(role)) out.push(`${row.type}: unknown role ${role}`);
      if (row.hook_tokens.length > 0 && !row.roles.includes("hook")) out.push(`${row.type}: hook_tokens without the hook role`);
      if (row.remote_access !== null && !(REMOTE_ACCESS_LEVELS as readonly string[]).includes(row.remote_access)) out.push(`${row.type}: unknown remote_access ${String(row.remote_access)}`);
      if (row.remote_access === undefined) out.push(`${row.type}: every row needs remote_access (a level or null)`);
      if (row.provisional !== undefined && (typeof row.provisional !== "string" || row.provisional.trim() === "")) out.push(`${row.type}: provisional must say until when`);
      if (row.provisional !== undefined && row.remote_access !== null) out.push(`${row.type}: a provisional row is never remote, so no remote client depends on it`);
      if ((row.roles as string[]).includes("remote")) out.push(`${row.type}: the remote role is granted by remote_access, never by roles`);
      if ((row.roles as string[]).includes("peer")) out.push(`${row.type}: the peer role is granted by "peer": true, never by roles`);
      if (row.peer !== undefined && typeof row.peer !== "boolean") out.push(`${row.type}: peer must be true or false`);
      if (row.peer === true && !PEER_CALLABLE.test(row.type) && (row.remote_access === null || row.remote_access === undefined)) out.push(`${row.type}: only sync.*, owner.*, and phone-callable rows may be peer-callable (M21 section 6)`);
      if (row.peer === true && REMOTE_ADMIN.test(row.type)) out.push(`${row.type}: remote, device and peer-set administration is never peer-callable`);
      if (row.peer === true && row.provisional !== undefined) out.push(`${row.type}: a provisional row is never peer-callable`);
      // Device and remote administration stay desktop-only (strategy section 5, "Privilege creep").
      if (REMOTE_ADMIN.test(row.type) && row.type !== "remote.whoami" && row.remote_access !== null) out.push(`${row.type}: remote and device administration is never remote`);
      if (row.class === "Mutation" && row.request !== null && this.schemas.has(row.request) && !this.schemas.requiredNames(row.request).has("command_id")) {
        out.push(`${row.type}: a Mutation schema must require command_id (M4 section 7.1)`);
      }
    }
    const feedback = this.rows.filter((row) => row.type === CONTROL_TYPE);
    if (feedback.length !== 1 || feedback[0]?.class !== "Control") out.push("status.feedback must have exactly one Control row");
    for (const row of this.rows.filter((candidate) => candidate.class === "Control")) {
      if (row.type !== CONTROL_TYPE || row.variant !== null || row.group !== "Analytics" || row.kind !== "req" ||
          [...row.roles].sort().join(",") !== "cli,desktop" || row.hook_tokens.length !== 0 || row.core !== false ||
          row.capability !== null || row.since_minor !== 0 || row.phase !== "1.8" || row.event !== null ||
          row.direction !== undefined || row.request !== CONTROL_REQUEST || row.response !== CONTROL_RESPONSE) {
        out.push(`${row.type}: Control is reserved for the approved desktop/cli status.feedback append`);
      }
      for (const ref of [row.request, row.response]) {
        if (ref !== null && this.schemas.has(ref) && !isOpenObjectOnly(this.schemas.node(ref).node)) {
          out.push(`${row.type}: Control bodies must be open object-only schemas without command_id or receipt fields`);
        }
      }
    }
    for (const def of ["Request", "Response", "Event", "Envelope"]) {
      if (!this.schemas.has(`envelope.schema.json#/$defs/${def}`)) out.push(`envelope.schema.json#/$defs/${def} does not resolve`);
    }
    for (const type of COMPATIBILITY_CORE) if (!this.byType.has(type)) out.push(`${type}: compatibility-core type missing from the registry`);
    out.push(...this.schemas.danglingRefs().map((ref) => `dangling $ref ${ref}`));
    for (const ref of Object.values(ERROR_DETAILS_REF)) if (!this.schemas.has(ref)) out.push(`error details schema ${ref} does not resolve`);
    return out;
  }

  /** The row for a type and body, honoring variants (M4 section 5.2). */
  lookup(type: string, body?: Record<string, unknown>): RegistryRow | undefined {
    const rows = this.byType.get(type);
    if (rows === undefined) return undefined;
    if (rows.length === 1 && rows[0]?.variant === null) return rows[0];
    return rows.find((row) => row.variant !== null && body !== undefined && body[row.variant.field] === row.variant.value);
  }

  types(): string[] {
    return [...this.byType.keys()];
  }

  /** The schema ref for one direction of a row. */
  refFor(row: RegistryRow, direction: Direction): string | null {
    return direction === "request" ? row.request : direction === "response" ? row.response : row.event;
  }

  validateEnvelope(message: unknown): Violation | null {
    return this.enabled ? this.schemas.check("envelope.schema.json#/$defs/Envelope", message) : null;
  }

  /** Validates a body for a registered type; an unregistered type is the caller's E_UNKNOWN_TYPE. */
  validateBody(type: string, direction: Direction, body: unknown): Violation | null {
    if (!this.enabled) return null;
    const row = this.lookup(type, body as Record<string, unknown>);
    const ref = row === undefined ? null : this.refFor(row, direction);
    if (ref === null) {
      return { pointer: "", keyword: "type", path: "$", reason: `${type} has no ${direction} schema` };
    }
    return this.schemas.check(ref, body);
  }

  /** Validates an error's `details` where common.schema.json defines their shape. */
  validateErrorDetails(code: string, details: unknown): Violation | null {
    const ref = ERROR_DETAILS_REF[code];
    return !this.enabled || ref === undefined ? null : this.schemas.check(ref, details);
  }
}
