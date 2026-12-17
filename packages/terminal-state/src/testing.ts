// Test support for conformance/terminal. Conformance code may not import
// @xterm/headless (lint rule from KAI-004), so reference terminals and the
// engine probe reach it through this entry point.
import { defaultTerminalFactory, type EngineOptions } from "./headless-adapter.js";
import { learnCharsets } from "./engine-probe.js";

export { readEngineState, readParserState, cellExtras, attrWords, learnCharsets, ProbeError } from "./engine-probe.js";
export type { EngineState, BufferProbe, AttrWords, ParserProbe } from "./engine-probe.js";
export { GroundTracker, ParserState } from "./ground-tracker.js";
export { defaultTerminalFactory } from "./headless-adapter.js";
export type { TerminalFactory, EngineOptions } from "./headless-adapter.js";
export { sgrFor } from "./sgr.js";

/** A raw headless terminal configured exactly like a model's, for reference runs. */
export function createEngineTerminal(options: EngineOptions): unknown {
  learnCharsets(() => defaultTerminalFactory({ cols: 20, rows: 6, scrollback: 0 }));
  return defaultTerminalFactory(options);
}
