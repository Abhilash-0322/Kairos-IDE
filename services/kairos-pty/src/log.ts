// Bounded JSON-lines log (M2 section 3): rotation at 10 MiB, 3 files.
// Callers pass identifiers, sizes, and codes only, never argv, env, or terminal bytes.
import { closeSync, existsSync, fstatSync, openSync, renameSync, rmSync, writeSync } from "node:fs";

const ROTATE_BYTES = 10 * 1024 * 1024;
const FILES = 3;

export type LogFields = Record<string, string | number | boolean | null | undefined | readonly number[]>;

export class Log {
  private fd: number | null = null;
  private size = 0;
  private readonly path: string | null;

  constructor(path: string | null) {
    this.path = path;
    if (path !== null) {
      this.fd = openSync(path, "a", 0o600);
      this.size = fstatSync(this.fd).size;
    }
  }

  write(event: string, fields: LogFields = {}): void {
    const line = `${JSON.stringify({ t: new Date().toISOString(), event, ...fields })}\n`;
    if (this.fd === null) {
      process.stderr.write(line);
      return;
    }
    const bytes = Buffer.from(line);
    if (this.size + bytes.length > ROTATE_BYTES) {
      this.rotate();
    }
    writeSync(this.fd, bytes);
    this.size += bytes.length;
  }

  private rotate(): void {
    const path = this.path as string;
    closeSync(this.fd as number);
    rmSync(`${path}.${FILES - 1}`, { force: true });
    for (let index = FILES - 2; index >= 1; index -= 1) {
      if (existsSync(`${path}.${index}`)) {
        renameSync(`${path}.${index}`, `${path}.${index + 1}`);
      }
    }
    renameSync(path, `${path}.1`);
    this.fd = openSync(path, "a", 0o600);
    this.size = 0;
  }
}
