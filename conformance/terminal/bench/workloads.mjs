// Benchmark workloads at the M3-C13 size: 200 columns, 50 visible rows, and
// 2,000 scrollback lines (2,050 lines in all).
import { chunked, GENERATORS } from "../generators.mjs";

export const COLS = 200;
export const ROWS = 50;
export const LINES = 2050;

/** Typical agent output: coloured log lines with SGR runs and some wide text. */
function coloredLog() {
  const words = ["build", "test", "lint", "agent", "session", "snapshot", "restore", "terminal", "kairos", "model"];
  const lines = [];
  let n = 7;
  for (let y = 0; y < LINES; y++) {
    let line = `\x1b[38;5;${244 + (y % 8)}m${String(y).padStart(5, "0")}\x1b[0m `;
    let visible = 6;
    while (visible < COLS - 12) {
      n = (Math.imul(n, 1103515245) + 12345) >>> 0;
      const w = words[n % words.length];
      if (n % 11 === 0) {
        line += "中文 ";
        visible += 5;
      } else {
        line += n % 7 === 0 ? `\x1b[1;3${n % 8}m${w}\x1b[0m ` : `${w} `;
        visible += w.length + 1;
      }
    }
    lines.push(line);
  }
  return chunked(new TextEncoder().encode(lines.join("\r\n")), 65536);
}

/** Numbers events from seq 1, as a host stream would. */
const numbered = (events) => events.map((e, i) => ({ ...e, seq: i + 1, replay: false }));

export const WORKLOADS = {
  "colored-log": () => numbered(coloredLog()),
  "truecolor-grid": () => numbered(GENERATORS["truecolor-grid"]({ cols: COLS, lines: LINES })),
};
