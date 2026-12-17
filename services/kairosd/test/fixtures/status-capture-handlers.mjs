// Focused capture tests only. No production handler/fixture replacement.
import { applyRuntimeTrigger, statusCaptureMatches, validateHistoricalGeneration, withStatusCapture } from "@kairos/domain";

export const handlers = {
  "test.status_capture_matches": (tx, expected) => statusCaptureMatches(tx, expected),
  "test.status_history_matches": (tx, ref) => validateHistoricalGeneration(tx, ref),
  "test.status_capture_failure": (tx, args) => withStatusCapture(
    { get() { throw new Error("injected optional capture failure"); } },
    { ...args, capture_status: true },
    () => applyRuntimeTrigger(tx, args),
  ),
};
