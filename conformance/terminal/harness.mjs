// Shared harness: feeds byte streams to models and reference terminals, takes
// snapshots, restores them, and compares (KAI-007 SC3, SC4, SC5).
import { createHeadlessAdapter } from "@kairos/terminal-state";
import * as testing from "@kairos/terminal-state/testing";
import { captureState, compareStates } from "./comparator.mjs";

// The probe maps charset objects to designators; learn the table once.
testing.learnCharsets(() => testing.defaultTerminalFactory({ cols: 20, rows: 6, scrollback: 0 }));

export const probe = { readEngineState: testing.readEngineState, cellExtras: testing.cellExtras };

export const DEFAULT_PALETTE = {
  fg: "#d0d0d0",
  bg: "#101010",
  cursor: "#ffffff",
  ansi: ["#000000", "#cd0000", "#00cd00", "#cdcd00", "#0000ee", "#cd00cd", "#00cdcd", "#e5e5e5",
    "#7f7f7f", "#ff0000", "#00ff00", "#ffff00", "#5c5cff", "#ff00ff", "#00ffff", "#ffffff"],
};

export function writeAsync(term, data) {
  return new Promise((resolve) => term.write(data, resolve));
}

/** A raw reference terminal fed by plain writes. */
export function referenceTerminal(cols, rows, scrollback = 2000) {
  return testing.createEngineTerminal({ cols, rows, scrollback });
}

/** Applies stream events to a reference terminal: bytes in order, resizes in order. */
export async function feedReference(term, events) {
  for (const event of events) {
    if (event.kind === "resize") {
      await writeAsync(term, "");
      term.resize(event.cols, event.rows);
    } else {
      await writeAsync(term, event.bytes);
    }
  }
}

export function openModel(adapter, cols, rows, firstSeq = 1) {
  return adapter.open({ cols, rows, firstSeq, fidelity: "declared", scrollbackLines: 2000, palette: DEFAULT_PALETTE, key: { session_id: "fixture", runtime_epoch: 1 } });
}

export { createHeadlessAdapter, captureState, compareStates, testing };
