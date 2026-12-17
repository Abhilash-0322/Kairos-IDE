set -eu
cd ~/kairos
bash scripts/install.sh --only packages --yes
node=$PWD/node_modules/.bin/node
# The Mac app swap is tested only here, with stand-ins: those steps never run on a Mac as a test.
"$node" --test scripts/test/dependencies.test.mjs
(cd services/kairos-pty && "$node" -e '
  const child = require("node-pty").spawn("/bin/echo", ["node-pty works"], {});
  let text = ""; child.onData((data) => { text += data; });
  child.onExit(({ exitCode }) => { console.log(text.trim()); process.exit(exitCode === 0 && text.includes("works") ? 0 : 1); });')
(cd "$(ls -d node_modules/.pnpm/better-sqlite3*/node_modules/better-sqlite3 | head -n 1)" && "$node" -e '
  console.log("better-sqlite3 works, SQLite", new (require("."))(":memory:").prepare("select sqlite_version() v").get().v);')
