// KSP's binary rules (M4 sections 3.1, 4.3, and 4.4) over the shared M2 codec.
// No Node built-ins: the webview client imports this file (M13 section 9.3).
import { BIN, FrameError, checkBinaryRules, type BinaryFrame } from "../pty/codec.js";
import { KSP_LIMITS } from "./version.js";

/** Binary types each side may receive on KSP. Model frames never cross KSP (M4 section 3.1). */
export const KSP_BIN_FROM_CLIENT: readonly number[] = Object.freeze([BIN.input]);
export const KSP_BIN_TO_CLIENT: readonly number[] = Object.freeze([BIN.output, BIN.snapshot_chunk]);

/**
 * M4 section 4.4's binary rows for a frame the receiver got: unknown or
 * model bin_type, wrong direction, nonzero bin_flags (the replay bit is
 * always 0 on KSP), nonzero lease_gen off `input`, and payload bounds.
 * `parseBinary` already refused nonzero binary reserved bytes.
 */
export function checkKspBinary(frame: BinaryFrame, receiver: "daemon" | "client"): void {
  checkBinaryRules(frame, receiver === "daemon" ? KSP_BIN_FROM_CLIENT : KSP_BIN_TO_CLIENT);
  if (frame.binType === BIN.input && frame.payload.length > KSP_LIMITS.max_input_payload) {
    throw new FrameError(`input payload is ${frame.payload.length} bytes, over max_input_payload ${KSP_LIMITS.max_input_payload}`);
  }
}
