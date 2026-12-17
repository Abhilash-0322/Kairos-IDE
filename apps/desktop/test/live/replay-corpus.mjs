// Replays a recorded terminal corpus fixture as a session's program (M15-C1's
// "recorded Codex stream"): writes the fixture's output bytes to stdout in
// order, then stays alive so the session keeps its final screen.
//   node apps/desktop/test/live/replay-corpus.mjs codex-session.json
import { readIndex, loadFixture, streamBytes } from "../../../../conformance/terminal/corpus.mjs";

const file = process.argv[2];
const entry = (readIndex().fixtures ?? readIndex()).find((e) => e.file === file);
if (entry === undefined) { console.error(`no corpus fixture ${file}`); process.exit(2); }
const { events } = loadFixture(entry);
process.stdout.write(streamBytes(events));
setInterval(() => {}, 1 << 30);
