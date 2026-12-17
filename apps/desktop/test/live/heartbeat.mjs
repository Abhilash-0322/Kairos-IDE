// M1-C2's heartbeat workload for M15-C6: every 100 ms append the wall-clock
// time to <hb-file> and write 64 KiB to stdout; the process writes its PID to
// <pid-file> once. The largest gap between heartbeats around a UI event is the
// measure (M1-C2: at or under 1 s).
//   node apps/desktop/test/live/heartbeat.mjs <hb-file> <pid-file>
import { appendFileSync, writeFileSync } from "node:fs";
const [hbFile, pidFile] = process.argv.slice(2);
writeFileSync(pidFile, String(process.pid));
const block = Buffer.alloc(64 * 1024, "heartbeat-payload ").toString("latin1");
setInterval(() => {
  appendFileSync(hbFile, `${Date.now()}\n`);
  process.stdout.write(block);
}, 100);
