// Generated fixtures: streams too large to store, rebuilt deterministically.
// index.json pins the sha256 of each generated stream, so a generator change
// fails the corpus check.

/** Splits a byte stream into output events of `chunk` bytes. */
export function chunked(bytes, chunk) {
  const events = [];
  for (let at = 0; at < bytes.length; at += chunk) {
    events.push({ kind: "output", t: 0, bytes: bytes.subarray(at, Math.min(at + chunk, bytes.length)) });
  }
  return events;
}

/**
 * M3-C20: a unique truecolour per cell over rows lines of cols cells, the
 * worst case for snapshot size. Rows beyond the viewport land in scrollback.
 */
function truecolorGrid({ cols, lines }) {
  const encoder = new TextEncoder();
  const parts = [];
  let n = 0;
  for (let y = 0; y < lines; y++) {
    let row = "";
    for (let x = 0; x < cols; x++) {
      n += 1;
      row += `\x1b[38;2;${(n >> 16) & 0xff};${(n >> 8) & 0xff};${n & 0xff};48;2;${n & 0xff};${(n >> 8) & 0xff};${(n >> 16) & 0xff}m${String.fromCharCode(33 + (n % 94))}`;
    }
    parts.push(row);
  }
  return chunked(encoder.encode(parts.join("\x1b[0m\r\n")), 65536);
}

export const GENERATORS = { "truecolor-grid": truecolorGrid };
