// Drives dev-probe.ts in a running probe dev app (vite.probe.config.mjs):
//   node test/live/probe-client.mjs report
//   node test/live/probe-client.mjs cells
//   node test/live/probe-client.mjs click <css-selector> [text]
//   node test/live/probe-client.mjs type <text>      (\r for Enter)
//   node test/live/probe-client.mjs reload
//   node test/live/probe-client.mjs set <css-selector> <value> [task-text]   (select or input; scoped to the task row containing task-text)
// Prints the webview's JSON reply. The dev server listens on 5173 (vite.config.ts).
const [op = "report", selector, text] = process.argv.slice(2);
const command = op === "click" ? { op, selector, ...(text === undefined ? {} : { text }) }
  : op === "type" || op === "keys" ? { op, text: selector.replaceAll("\\r", "\r") }
  : op === "fault" ? { op, kind: selector }
  : op === "mouse" ? { op, col: Number(selector), row: Number(text) }
  : op === "set" ? { op, selector, value: text, ...(process.argv[5] === undefined ? {} : { within: process.argv[5] }) }
  : { op };
const res = await fetch("http://localhost:5173/__kairos_probe", { method: "POST", body: JSON.stringify(command) });
console.log(JSON.stringify(await res.json(), null, 2));
process.exitCode = res.ok ? 0 : 1;
