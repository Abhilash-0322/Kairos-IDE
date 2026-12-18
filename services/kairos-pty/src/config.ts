// M2 section 3: the command line both candidates accept, and its exit codes.
import { isAbsolute } from "node:path";
import { LIMITS } from "@kairos/ksp/pty";

export const EXIT = Object.freeze({ drained: 0, endpointServed: 10, tokenUnreadable: 11, invalidConfig: 12, internal: 70 });

export type Config = {
  endpoint: string;
  tokenFile: string;
  model: "process" | "none";
  modelEntry: string | null;
  nodePath: string | null;
  logFile: string | null;
  /** The live-session cap (KAI-178): LIMITS.max_sessions, or a lower `--max-sessions`. */
  maxSessions: number;
};

const FLAGS = new Set(["--endpoint", "--token-file", "--model", "--model-entry", "--node-path", "--log-file", "--max-sessions"]);
const MAX_SOCKET_PATH = 100;

export function parseConfig(argv: readonly string[], platform: NodeJS.Platform = process.platform): Config | string {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i] as string;
    const value = argv[i + 1];
    if (!FLAGS.has(flag)) {
      return `unknown flag ${flag}`;
    }
    if (value === undefined) {
      return `${flag} needs a value`;
    }
    if (values.has(flag)) {
      return `${flag} given twice`;
    }
    values.set(flag, value);
  }
  const endpoint = values.get("--endpoint");
  const tokenFile = values.get("--token-file");
  const model = values.get("--model") ?? "process";
  if (endpoint === undefined || tokenFile === undefined) {
    return "--endpoint and --token-file are required";
  }
  if (model !== "process" && model !== "none") {
    return `--model must be process or none, got ${model}`;
  }
  if (platform !== "win32") {
    if (!isAbsolute(endpoint)) {
      return "--endpoint must be an absolute socket path";
    }
    if (Buffer.byteLength(endpoint) > MAX_SOCKET_PATH) {
      return `--endpoint is ${Buffer.byteLength(endpoint)} bytes; the limit is ${MAX_SOCKET_PATH}`;
    }
  } else if (!/^\\\\\.\\pipe\\[^\\]+$/.test(endpoint)) {
    return "--endpoint must be a \\\\.\\pipe\\<name> path on Windows";
  }
  const modelEntry = values.get("--model-entry") ?? null;
  const nodePath = values.get("--node-path") ?? null;
  if (model === "process" && (modelEntry === null || nodePath === null)) {
    return "--model process needs --model-entry and --node-path";
  }
  const cap = values.get("--max-sessions");
  const maxSessions = cap === undefined ? LIMITS.max_sessions : /^[0-9]+$/.test(cap) ? Number(cap) : 0;
  if (maxSessions < 1 || maxSessions > LIMITS.max_sessions) {
    return `--max-sessions must be a whole number from 1 to ${LIMITS.max_sessions}, got ${cap}`;
  }
  return { endpoint, tokenFile, model, modelEntry, nodePath, logFile: values.get("--log-file") ?? null, maxSessions };
}
