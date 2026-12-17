// This module must load even when the optional analytics package cannot load.
// All producer/service imports are type-only; it adds no queue, timer, storage call or wait.
import type { LaunchUsagePort } from "./launch/usage.js";
import type { ResolvedStatusFrame, StatusAnalyticsCapture } from "./ksp/status-source.js";
import type { UsageService } from "./usage.js";

export type CaptureStatusAnalytics = (agentId: string) => Promise<StatusAnalyticsCapture | null>;
export type UsageAdapterStream = "usage_events" | "status_samples";
export type UsageAdapterDrop = "disabled" | "unavailable" | "invalid" | "write_failed";
export type UsageAdapterCounters = Record<UsageAdapterStream, Record<UsageAdapterDrop, number>>;

export interface UsageAnalyticsAdapterOptions {
  current(): UsageService | null;
  /** An optional no-op policy, also usable by the isolated disabled fixture. */
  enabled?: () => boolean;
  dropped(stream: UsageAdapterStream, rows: number, reason: UsageAdapterDrop): void;
}

export interface UsageAnalyticsAdapter extends LaunchUsagePort {
  recordResolved(frame: ResolvedStatusFrame): void;
  readonly counters: UsageAdapterCounters;
}

/** Synchronous bounded forwarding into the service's existing telemetry queues. Never throws. */
export function createUsageAnalyticsAdapter(options: UsageAnalyticsAdapterOptions): UsageAnalyticsAdapter {
  const empty = () => ({ disabled: 0, unavailable: 0, invalid: 0, write_failed: 0 });
  const counters: UsageAdapterCounters = { usage_events: empty(), status_samples: empty() };
  const drop = (stream: UsageAdapterStream, rows: number, reason: UsageAdapterDrop): void => {
    counters[stream][reason] += rows;
    try { options.dropped(stream, rows, reason); } catch { /* Diagnostics cannot fail a producer. */ }
  };
  const forward = (stream: UsageAdapterStream, rows: number, call: (service: UsageService) => void): void => {
    try {
      if (options.enabled?.() === false) { drop(stream, rows, "disabled"); return; }
      const service = options.current();
      if (service === null) { drop(stream, rows, "unavailable"); return; }
      const result: unknown = call(service);
      // Defend against an accidentally async implementation without awaiting it.
      if (result !== undefined) void Promise.resolve(result).catch(() => drop(stream, rows, "write_failed"));
    } catch {
      drop(stream, rows, "write_failed");
    }
  };
  return {
    recordLaunch: (manifest) => forward("usage_events", 2, (service) => service.recordLaunch(manifest)),
    recordResolved: (frame) => forward("status_samples", 1, (service) => service.recordResolved(frame)),
    get counters() { return { usage_events: { ...counters.usage_events }, status_samples: { ...counters.status_samples } }; },
  };
}
