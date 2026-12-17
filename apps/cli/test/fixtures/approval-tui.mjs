// A stand-in agent TUI (ECX-030): draws one captured permission dialog in raw mode, logs every byte
// it reads, and redraws an idle screen when the approving key arrives.
//   node approval-tui.mjs <screens.json> <screen name> <key> <log file>
import { appendFileSync, readFileSync } from "node:fs";
const [screens, name, key, log] = process.argv.slice(2);
const draw = (rows) => process.stdout.write(`\u001b[2J\u001b[H${rows.join("\r\n")}`);
process.stdin.setRawMode(true);
process.stdin.on("data", (bytes) => {
  appendFileSync(log, `${JSON.stringify(bytes.toString())}\n`);
  if (bytes.toString() === key) draw(["working", "> "]);
});
draw(JSON.parse(readFileSync(screens, "utf8"))[name]);
