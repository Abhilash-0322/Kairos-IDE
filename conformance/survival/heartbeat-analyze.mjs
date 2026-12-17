// Reads a heartbeat side file and effects file (heartbeat.mjs) and reports
// what SC2 and SC5 need: the largest counter gap, whether the counter ever
// reset or skipped, and how many times the workload started.
import { existsSync, readFileSync } from "node:fs";

export function parseSide(text) {
  const ticks = [];
  let ended = null;
  for (const line of text.split("\n")) {
    if (!line) continue;
    const parts = line.split(" ");
    if (parts[0] === "end") {
      ended = { reason: parts[1], at: Number(parts[2]) };
      continue;
    }
    ticks.push({ counter: Number(parts[0]), at: Number(parts[1]) });
  }
  return { ticks, ended };
}

/**
 * Max gap between consecutive ticks whose interval overlaps [from, to]
 * (epoch ms). With no window, every gap counts. A gap still open at `to`
 * (the counter stopped) counts up to `to`, so a stalled agent cannot hide.
 */
export function analyzeHeartbeat(sideText, { from = -Infinity, to = Infinity, now = null } = {}) {
  const { ticks, ended } = parseSide(sideText);
  let maxGapMs = 0;
  let maxGapAt = null;
  let discontinuities = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    const a = ticks[i - 1];
    const b = ticks[i];
    if (b.counter !== a.counter + 1) discontinuities += 1;
    if (b.at >= from && a.at <= to) {
      const gap = b.at - a.at;
      if (gap > maxGapMs) {
        maxGapMs = gap;
        maxGapAt = a.at;
      }
    }
  }
  const last = ticks.at(-1);
  const end = now ?? (Number.isFinite(to) ? to : null);
  if (last && end !== null && end > last.at && last.at <= to && !ended) {
    const open = end - last.at;
    if (open > maxGapMs) {
      maxGapMs = open;
      maxGapAt = last.at;
    }
  }
  return {
    ticks: ticks.length,
    firstCounter: ticks[0]?.counter ?? null,
    lastCounter: last?.counter ?? null,
    lastAt: last?.at ?? null,
    maxGapMs,
    maxGapAt,
    discontinuities,
    ended,
  };
}

export function countStarts(effectsPath) {
  if (!existsSync(effectsPath)) return 0;
  return readFileSync(effectsPath, "utf8").split("\n").filter((l) => l.startsWith("start ")).length;
}
