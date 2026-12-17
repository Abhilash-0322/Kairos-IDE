// Launch-owned count-only telemetry boundary; analytics is optional and never awaited.
import { UUID_V7_PATTERN } from "@kairos/domain";
import type { LaunchContextBlock } from "./pipeline.js";

/** Non-negative safe integer when known; null honestly means not supplied/not measured. */
export type KnownLaunchCount = number | null;

/** Persisted once in the EXISTING spawn operation recovery payload, before host.spawn. */
export interface LaunchUsageManifest {
  readonly version: 1;
  readonly task_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly runtime_id: string;
  readonly runtime_epoch: number;
  /** tx.now() at the first committed spawn_start; never restamped on replay/recovery. */
  readonly ts: number;
  /** Canonical UUIDv7 pair minted ONCE by tx.newId(), retained across offers/recovery. */
  readonly agent_launch_event_id: string;
  readonly scoped_context_event_id: string;
  readonly provider: string;
  /** The recorded spec.runtime.version for THIS exact generation; never a fresh probe. */
  readonly provider_version: string | null;
  /** No canonical model is identified by the current launch surface. Never parse argv. */
  readonly model: string | null;
  /** Unicode code points in ONLY the Kairos-composed/provided text for this generation. */
  readonly prompt_characters: number;
  /** Explicit coverage: not a measurement of arbitrary argv/provider/system/history text. */
  readonly prompt_coverage: "kairos_provided_only";
  /** Current API cannot identify the whole provider prompt; do not substitute 0. */
  readonly whole_provider_prompt_characters: null;
  /** Actual selected block length; includes the selector's emitted headings/disclosures. */
  readonly scoped_context_characters: number;
  /** Production selector success must supply all four numeric values below. */
  readonly context_metadata: "selector" | "selection_failed" | "disabled" | "legacy_unknown";
  /** Original selector metadata; never substitute default 800/799 for absent values. */
  readonly x_tokens: KnownLaunchCount;
  readonly cap_tokens: KnownLaunchCount;
  readonly selected_facts: KnownLaunchCount;
  readonly excluded_facts: KnownLaunchCount;
}

/**
 * Optional synchronous, bounded enqueue-only port; absent means no analytics integration.
 * Offered AFTER a host-confirmed applied launch's existing terminal receipt/state COMMIT.
 * No await, result/ack, state transition, receipt decoration, storage append or backpressure.
 * Caller isolates a throwing or accidentally asynchronous sink from launch outcome/replay.
 * The mapper must stamp prompt_coverage on the canonical agent_launch component_detail;
 * it must not forward provider_version/whole_provider_prompt_characters as unknown top-level
 * UsageEventInput fields. These are provenance/coverage, not fabricated reported token counts.
 * Producer may reoffer the SAME immutable manifest after recovery/adoption. Consumers map
 * two revision=1 events with the stored UUIDs; existing (id,revision) PK dedups canonical rows.
 * Fire-and-forget may lose rows on unavailable/disabled/overflow/IO/crash. Not exactly-once
 * delivery. There is no new outbox, schema, journal operation or analytics receipt.
 */
export interface LaunchUsagePort {
  recordLaunch(manifest: Readonly<LaunchUsageManifest>): void;
}

export type LaunchUsageRef = Pick<LaunchUsageManifest, "task_id" | "agent_id" | "session_id" | "runtime_id" | "runtime_epoch">;
export type RecordedLaunchVersion = LaunchUsageRef & { provider: string; version: string | null };
export type LaunchUsageSeed = Pick<LaunchUsageManifest, "prompt_characters" | "prompt_coverage" | "whole_provider_prompt_characters" | "scoped_context_characters" | "context_metadata" | "x_tokens" | "cap_tokens" | "selected_facts" | "excluded_facts">;
export interface StoredLaunchUsage { eligible: boolean; manifest: Readonly<LaunchUsageManifest> }

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const optionalCount = (value: unknown) => value === null || count(value);
const facts = (entries: LaunchContextBlock["selected"]): number | null => {
  if (!Array.isArray(entries) || entries.some((entry) => !count(entry?.count))) return null;
  const total = entries.reduce((sum, entry) => sum + entry.count, 0);
  return count(total) ? total : null;
};

/** Measure the provided text here; only scalars leave. Selector facts are never reparsed. */
export function launchUsageSeed(context: LaunchContextBlock, mode: "selected" | "selection_failed" | "disabled",
  failedBudget?: { x_tokens: number; cap_tokens: number }): LaunchUsageSeed | null {
  try {
    const characters = [...context.text].length;
    const selected = facts(context.selected);
    const excluded = facts(context.excluded);
    const complete = count(context.x_tokens) && count(context.cap_tokens) && selected !== null && excluded !== null;
    // Production metadata is required, rather than silently downgraded to a legacy estimate.
    if (context.metadata_kind === "selector" && !complete) return null;
    return {
      prompt_characters: characters, scoped_context_characters: characters,
      prompt_coverage: "kairos_provided_only", whole_provider_prompt_characters: null,
      context_metadata: mode === "selected" ? complete ? "selector" : "legacy_unknown" : mode,
      x_tokens: count(context.x_tokens) ? context.x_tokens : count(failedBudget?.x_tokens) ? failedBudget!.x_tokens : null,
      cap_tokens: count(context.cap_tokens) ? context.cap_tokens : count(failedBudget?.cap_tokens) ? failedBudget!.cap_tokens : null,
      selected_facts: mode === "selected" ? selected : 0,
      excluded_facts: mode === "selected" ? excluded : null,
    };
  } catch { return null; }
}

const seedKeys = ["prompt_characters", "prompt_coverage", "whole_provider_prompt_characters", "scoped_context_characters", "context_metadata", "x_tokens", "cap_tokens", "selected_facts", "excluded_facts"] as const;
function validSeed(raw: unknown): raw is LaunchUsageSeed {
  if (!object(raw) || Object.keys(raw).length !== seedKeys.length || seedKeys.some((key) => !(key in raw))) return false;
  if (!count(raw["prompt_characters"]) || !count(raw["scoped_context_characters"]) || raw["prompt_coverage"] !== "kairos_provided_only" || raw["whole_provider_prompt_characters"] !== null) return false;
  if (!["selector", "selection_failed", "disabled", "legacy_unknown"].includes(String(raw["context_metadata"]))) return false;
  const values = [raw["x_tokens"], raw["cap_tokens"], raw["selected_facts"], raw["excluded_facts"]];
  return values.every(optionalCount) && (raw["context_metadata"] !== "selector" || values.every(count));
}
const referenceKeys = ["task_id", "agent_id", "session_id", "runtime_id"] as const;
export function validUsageRef(raw: unknown): raw is LaunchUsageRef {
  return object(raw) && referenceKeys.every((key) => { const value = raw[key]; return typeof value === "string" && UUID_V7_PATTERN.test(value); })
    && typeof raw["runtime_epoch"] === "number" && Number.isSafeInteger(raw["runtime_epoch"]) && raw["runtime_epoch"] >= 1;
}
export function matchesUsageRef(manifest: LaunchUsageRef, ref: LaunchUsageRef): boolean {
  return referenceKeys.every((key) => manifest[key] === ref[key]) && manifest.runtime_epoch === ref.runtime_epoch;
}

/** Writer-only construction: caller supplies its canonical row and clock/UUID methods. */
export function prepareLaunchUsage(seed: unknown, ref: LaunchUsageRef, runtime: unknown,
  tx: { now(): number; newId(): string }): StoredLaunchUsage | null {
  if (!validSeed(seed) || !validUsageRef(ref) || !object(runtime) || typeof runtime["provider"] !== "string"
    || (runtime["version"] !== null && typeof runtime["version"] !== "string")) return null;
  return { eligible: false, manifest: Object.freeze({ ...seed, ...ref, version: 1, ts: tx.now(),
    agent_launch_event_id: tx.newId(), scoped_context_event_id: tx.newId(),
    provider: runtime["provider"], provider_version: runtime["version"], model: null }) };
}

const manifestKeys = [...seedKeys, ...referenceKeys, "runtime_epoch", "version", "ts", "agent_launch_event_id", "scoped_context_event_id", "provider", "provider_version", "model"];
/** Rehydrate only this exact primitive-only descriptor; never forward extra stored fields. */
export function readLaunchUsage(raw: unknown, ref: LaunchUsageRef): StoredLaunchUsage | null {
  if (!object(raw) || typeof raw["eligible"] !== "boolean" || !object(raw["manifest"])) return null;
  const value = raw["manifest"];
  if (Object.keys(value).length !== manifestKeys.length || manifestKeys.some((key) => !(key in value))) return null;
  const seed = Object.fromEntries(seedKeys.map((key) => [key, value[key]]));
  const identity: unknown = value;
  if (!validSeed(seed) || !validUsageRef(identity) || !matchesUsageRef(identity, ref) || value["version"] !== 1 || !count(value["ts"])
    || typeof value["provider"] !== "string" || (value["provider_version"] !== null && typeof value["provider_version"] !== "string") || value["model"] !== null) return null;
  if (typeof value["agent_launch_event_id"] !== "string" || !UUID_V7_PATTERN.test(value["agent_launch_event_id"])
    || typeof value["scoped_context_event_id"] !== "string" || !UUID_V7_PATTERN.test(value["scoped_context_event_id"])
    || value["agent_launch_event_id"] === value["scoped_context_event_id"]) return null;
  return { eligible: raw["eligible"], manifest: Object.freeze({ ...value }) as unknown as LaunchUsageManifest };
}

/** Analytics observer and trace failures cannot change an already committed launch result. */
export function offerLaunchUsage(port: LaunchUsagePort | undefined, manifest: Readonly<LaunchUsageManifest>,
  trace: (event: string, fields: object) => void): void {
  const dropped = () => { try { trace("analytics.launch_offer_failed", { runtime_id: manifest.runtime_id }); } catch { /* Observer only. */ } };
  try {
    const result: unknown = port?.recordLaunch(Object.freeze({ ...manifest }));
    if (object(result) && typeof result["then"] === "function") void Promise.resolve(result).catch(dropped);
  } catch { dropped(); }
}
