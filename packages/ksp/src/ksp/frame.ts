// KSP frames are M2 section 4 frames, byte for byte (M4 section 4.1). This file
// gives Node callers the `Buffer` codec (../pty/frame.ts) plus KSP's binary
// rules (./binary-rules.ts); the codec is the one implementation in ../pty/codec.ts.
export {
  BIN,
  BIN_HEADER,
  FRAME_BINARY,
  FRAME_CONTROL,
  FRAME_HEADER,
  FrameDecoder,
  FrameError,
  encodeBinary,
  encodeBinaryParts,
  encodeControl,
  parseBinary,
  parseControlBody,
  type BinaryFrame,
  type RawFrame,
} from "../pty/frame.js";
export { KSP_BIN_FROM_CLIENT, KSP_BIN_TO_CLIENT, checkKspBinary } from "./binary-rules.js";
