// Prints the screen of a fixture after N events, for reviewing recordings.
// Usage: node conformance/terminal/tools/show-fixture.mjs <file> <n> [<n> ...]
import { loadFixture } from "../corpus.mjs";
import { referenceTerminal, writeAsync } from "../harness.mjs";
const file = process.argv[2]; const points = process.argv.slice(3).map(Number);
const { fixture, events } = loadFixture({ file });
const term = referenceTerminal(fixture.cols, fixture.rows);
let i = 0;
for (const p of points) {
  for (; i < Math.min(p, events.length); i++) { const e = events[i]; if (e.kind === "resize") { await writeAsync(term, ""); term.resize(e.cols, e.rows); } else await writeAsync(term, e.bytes); }
  const b = term.buffer.active; const lines = [];
  for (let y = b.baseY; y < b.length; y++) lines.push(b.getLine(y).translateToString(true));
  console.log(`=== after ${i}/${events.length} events (${b.type})\n` + lines.join("\n").replace(/\n+$/,""));
}
