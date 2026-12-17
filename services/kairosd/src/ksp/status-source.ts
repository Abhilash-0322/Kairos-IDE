// The one internal status/analytics boundary. No public KSP body or analytics schema changes.
import type { CapturedStatusInputs, StatusCaptureRef, StatusCaptureStamp, StatusView } from "@kairos/domain";

export type RuntimeStatusRef = Readonly<StatusCaptureRef>;
export type StatusGenerationKey = Readonly<{ session_id: string; runtime_epoch: number; runtime_id?: string }>;
export type StatusInvalidationReason = "committed" | "adopted" | "policy_changed" | "ended" | "evaluated";
export type StatusInvalidation = Readonly<{ ref: RuntimeStatusRef; reason: StatusInvalidationReason }>;

export interface ResolvedStatusFrame extends Readonly<StatusCaptureStamp> {
  readonly resolved_at: number;
  readonly delivery: Readonly<{ source_instance: string; sequence: number }>;
  readonly shown_arm: "control";
  readonly arms: Readonly<{ control: Readonly<StatusView> }>;
  /** Internal event-driven due marker. It creates no clock or timer. */
  readonly next_boundary_at: number | null;
}

export type ResolvedStatusSource = (agentId: string) => Promise<ResolvedStatusFrame | null>;
export type ResolvedStatusListener = (frame: ResolvedStatusFrame) => void;
export type RuntimeProviderVersion = (ref: RuntimeStatusRef) => Promise<string | null>;
export type StatusAnalyticsCapture = Readonly<{ resolved: ResolvedStatusFrame; provider_version: string | null }>;

export interface StatusResolverSource {
  captureResolved: ResolvedStatusSource;
  captureGeneration(key: StatusGenerationKey): Promise<ResolvedStatusFrame | null>;
}

/** New owner callbacks are optional and never awaited by a state/launch producer. */
export interface StatusResolutionObserver {
  resolved: ResolvedStatusListener;
  invalidated(key: StatusGenerationKey, reason: StatusInvalidationReason): void;
}

/** A receipt/transition adapter calls this only AFTER its storage promise commits. */
export interface CommittedStatusObserver {
  committed(capture: CapturedStatusInputs): void;
}

export function statusGenerationId(ref: StatusGenerationKey): string {
  return JSON.stringify([ref.session_id, ref.runtime_epoch, ref.runtime_id ?? null]);
}

/** Isolates both a throwing void port and an accidentally returned rejected promise. */
export function offerStatus<T>(listener: ((value: T) => void) | undefined, value: T, dropped: (() => void) | undefined): void {
  if (listener === undefined) return;
  const failed = () => { try { dropped?.(); } catch { /* Diagnostics cannot break the producer. */ } };
  try { void Promise.resolve(listener(value)).catch(failed); } catch { failed(); }
}
