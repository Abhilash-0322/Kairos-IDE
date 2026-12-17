// The M7 content-addressed blob store (docs/modules/m7-library.md sections 2 and 3). A blob is
// immutable and named by the SHA-256 of its bytes. A put writes a temp file, fsyncs it, renames
// it to its final path, and fsyncs the directory, so a caller that commits a manifest row after
// `put` resolves never names an unfinished blob (master plan section 2.1 rule 3).
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { blobPath, DIGEST } from "./paths.js";

export type PutResult = { hash: string; size: number; path: string; existed: boolean; repaired: boolean };
export type Verification = "ok" | "mismatch" | "missing";

export const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function fsyncDir(dir: string): Promise<void> {
  // Windows refuses to flush a folder (EPERM); NTFS journals the rename itself.
  if (process.platform === "win32") return;
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export class BlobStore {
  readonly root: string;
  readonly staging: string;

  /** `root` is `<support>/artifacts`. */
  constructor(root: string) {
    this.root = root;
    this.staging = join(root, "tmp");
  }

  pathOf(hash: string): string {
    return blobPath(this.root, hash);
  }

  /** Stores the bytes once. An existing blob with matching bytes is reused; a corrupt one is replaced. */
  async put(bytes: Uint8Array): Promise<PutResult> {
    const hash = sha256(bytes);
    const path = this.pathOf(hash);
    let repaired = false;
    if ((await this.verify(hash)) === "ok") return { hash, size: bytes.byteLength, path, existed: true, repaired };
    try {
      await lstat(path);
      repaired = true; // present but wrong: rewrite through the same atomic path
    } catch {
      /* absent */
    }
    await mkdir(this.staging, { recursive: true, mode: 0o700 });
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = join(this.staging, `${hash.slice(0, 16)}-${randomUUID()}.tmp`);
    const handle = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
    await fsyncDir(dirname(path));
    return { hash, size: bytes.byteLength, path, existed: false, repaired };
  }

  /**
   * KAI-156: removes a blob no artifact names any more (`library.delete`). Absent is fine. The
   * caller makes sure no commit is putting the same bytes meanwhile.
   */
  async remove(hash: string): Promise<boolean> {
    const path = this.pathOf(hash);
    try {
      await lstat(path);
    } catch {
      return false;
    }
    await rm(path, { force: true });
    await fsyncDir(dirname(path));
    return true;
  }

  /** `ok` when the blob exists as a regular file whose bytes hash to its name. */
  async verify(hash: string, size?: number): Promise<Verification> {
    if (!DIGEST.test(hash)) return "missing";
    const path = this.pathOf(hash);
    let info;
    try {
      info = await lstat(path);
    } catch {
      return "missing";
    }
    if (!info.isFile()) return "mismatch";
    if (size !== undefined && info.size !== size) return "mismatch";
    return sha256(await readFile(path)) === hash ? "ok" : "mismatch";
  }

  /** The blob's bytes, or at most `limit` of them. Throws when the blob is missing. */
  async read(hash: string, limit?: number): Promise<Buffer> {
    const path = this.pathOf(hash);
    if (limit === undefined) return readFile(path);
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const size = (await handle.stat()).size;
      const buffer = Buffer.alloc(Math.min(size, limit));
      await handle.read(buffer, 0, buffer.length, 0);
      return buffer;
    } finally {
      await handle.close();
    }
  }

  /** Startup: removes staging files older than `maxAgeMs` (a crash between write and rename). */
  async cleanStaging(maxAgeMs = 3_600_000, now = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await readdir(this.staging);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const name of names) {
      const path = join(this.staging, name);
      try {
        if (now - (await stat(path)).mtimeMs > maxAgeMs) {
          await rm(path, { force: true });
          removed += 1;
        }
      } catch {
        /* raced with another cleaner */
      }
    }
    return removed;
  }
}
