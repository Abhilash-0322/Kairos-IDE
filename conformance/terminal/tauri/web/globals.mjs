// Node globals the job modules read (Buffer, process.env, process.argv).
// Imported first by main.mjs, before any job module evaluates.
import { Buffer } from "./shims/buffer.mjs";

const params = globalThis.__KAI_HARNESS ?? {};
globalThis.Buffer = Buffer;
globalThis.process = { env: { ...(params.env ?? {}) }, argv: [], exitCode: 0 };
