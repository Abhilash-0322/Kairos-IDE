// kairosd's log file, with a size limit (KAI-240). At the limit `kairosd.log` becomes `kairosd.log.1`,
// the numbered files move up by one, and the last one is dropped.
import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

/** About a week of a busy kairosd, and 50 MB at most. */
const LIMIT_BYTES = 10_000_000;
const OLD_FILES = 4;

const sizeOf = (path: string): number => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

/**
 * Moves a log that is already over the limit aside, to a name no rotation touches. This writer never goes
 * over the limit, so such a file comes from a version that had none. Deleting it is the user's choice.
 */
function keepOlderLog(path: string, limit: number): void {
  if (sizeOf(path) <= limit) return;
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "");
  for (let n = 0; ; n += 1) {
    const kept = join(dirname(path), `kairosd.kept-${stamp}${n === 0 ? "" : `-${n}`}.log`);
    if (existsSync(kept)) continue;
    renameSync(path, kept);
    return;
  }
}

function rotate(path: string, oldFiles: number): void {
  for (let n = oldFiles; n > 0; n -= 1) {
    const from = n === 1 ? path : `${path}.${n - 1}`;
    if (existsSync(from)) renameSync(from, `${path}.${n}`);
  }
}

/** Appends lines to `path`. A file that cannot be renamed (Windows, while a viewer has it open) keeps growing until it can. */
export function openLog(path: string, { limit = LIMIT_BYTES, oldFiles = OLD_FILES } = {}): (line: string) => void {
  const attempt = (move: () => void): void => { try { move(); } catch { /* keep writing to the same file */ } };
  attempt(() => keepOlderLog(path, limit));
  return (line) => {
    const bytes = Buffer.from(`${line}\n`);
    // The size is read each time: a second kairosd that is about to refuse to start writes here too.
    const size = sizeOf(path);
    if (size > 0 && size + bytes.length > limit) attempt(() => rotate(path, oldFiles));
    appendFileSync(path, bytes, { mode: 0o600 });
  };
}
