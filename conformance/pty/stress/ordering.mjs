// ID: STR-C02
// G10, M2-C2, KAI-006 R4: 30 sessions x 1,000 resizes with output flowing; zero seq gaps or
// reorders, and every size the child reports follows a resize to that size (rule O2).
import { spawnChild, startHost } from "../lib/harness.mjs";
import { verdict, writeResult } from "./common.mjs";

const SESSIONS = 30;
const RESIZES = 1_000;
const dims = (i) => ({ cols: 20 + (i % 480), rows: 10 + Math.floor(i / 480) });

/**
 * Checks one stream incrementally, then drops what it checked, so 30 streams of output
 * never pile up in the driver. Tracks the first seq of each resize and every W<c>x<r>;
 * token the child printed, with the seq of the output event that completed it.
 */
function checker(kid, failures) {
  const firstResize = new Map();
  let carry = "";
  let expected = 1;
  let resizes = 0;
  return {
    drain() {
      const events = kid.stream.events.splice(0);
      kid.stream.chunks.length = 0;
      for (const event of events) {
        if (event.seq !== expected) {
          failures.push(`${kid.key.session_id}: seq ${event.seq}, expected ${expected}`);
        }
        expected = event.seq + 1;
        if (event.kind === "resize") {
          resizes += 1;
          const key = `${event.dims.cols}x${event.dims.rows}`;
          if (!firstResize.has(key)) {
            firstResize.set(key, event.seq);
          }
        } else if (event.kind === "output") {
          const text = carry + event.payload.toString("latin1").replace(/x+/g, "x");
          for (const match of text.matchAll(/W(\d+)x(\d+);/g)) {
            const first = firstResize.get(`${match[1]}x${match[2]}`);
            if (first === undefined || first > event.seq) {
              failures.push(`O2: ${match[0]} at seq ${event.seq} precedes its resize (${first})`);
            }
          }
          carry = text.slice(-16);
        }
      }
    },
    get resizes() {
      return resizes;
    },
  };
}

export async function run() {
  const host = await startHost({ model: "none" });
  const c = await host.connect();
  const failures = [];
  try {
    const kids = [];
    for (let i = 0; i < SESSIONS; i += 1) {
      kids.push(await spawnChild(c, "winch-flood", [5]));
    }
    const checks = kids.map((kid) => checker(kid, failures));
    const timer = setInterval(() => checks.forEach((check) => check.drain()), 200);
    await Promise.all(kids.map(async (kid) => {
      for (let i = 0; i < RESIZES; i += 1) {
        await c.request("pty.resize", { ...kid.key, ...dims(i), lease_gen: 1 });
      }
    }));
    for (const kid of kids) {
      await c.request("pty.terminate", { ...kid.key, grace_ms: 0 });
    }
    for (const kid of kids) {
      await c.waitExit(kid.key, 60_000);
    }
    clearInterval(timer);
    checks.forEach((check, index) => {
      check.drain();
      if (check.resizes !== RESIZES) {
        failures.push(`${kids[index].key.session_id}: ${check.resizes} stream.resize events, expected ${RESIZES}`);
      }
    });
  } finally {
    await c.close();
    await host.stop();
  }
  failures.push(...c.auditErrors);
  const pass = failures.length === 0;
  const file = writeResult({ gate: "G10", pass, primary: "resizes", measurements: [{ name: "resizes", unit: "count", samples: [SESSIONS * RESIZES] }], labels: { failures: JSON.stringify(failures.slice(0, 20)) } });
  return verdict("G10", pass, `${SESSIONS} x ${RESIZES} resizes, ${failures.length} ordering failures`, file);
}
