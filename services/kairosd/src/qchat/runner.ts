// KAI-130: runs one QChat turn as a detached process group whose stdin, stdout, and stderr are files
// in the turn's folder (Focus Queue's QueueChatSessions keeps a turn in its own tmux session for the
// same reason): a turn survives a kairosd restart, and the next kairosd collects its reply from the
// files. A turn has no deadline; Stop, Clear, and closing its tab end the group.
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { runsExecutable, signalTree } from "../process-tree.js";
import { directCommand } from "../windows-command.js";

export interface QChatTurnSpec {
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  stdinFile: string;
  stdoutFile: string;
  stderrFile: string;
}

export interface QChatProcess {
  pid: number;
  /** Settles when the process exits; code is null after a signal. */
  exited: Promise<{ code: number | null }>;
}

export interface QChatRunner {
  /** Throws when the process cannot start (a missing executable, a bad cwd). */
  start(spec: QChatTurnSpec): Promise<QChatProcess>;
  /** Whether `pid` still runs `executable`, so a reused pid is not mistaken for a recovered turn. */
  alive(pid: number, executable: string): boolean;
  /** Ends the turn's whole process group: SIGTERM, then SIGKILL after a grace period. */
  kill(pid: number): void;
}

const KILL_GRACE_MS = 3_000;

const signalGroup = (pid: number, signal: NodeJS.Signals): void => {
  try { signalTree(pid, signal); } catch { /* already gone */ }
};

export const processRunner: QChatRunner = {
  start: (spec) => new Promise((resolve, reject) => {
    const fds = [openSync(spec.stdinFile, "r"), openSync(spec.stdoutFile, "a", 0o600), openSync(spec.stderrFile, "a", 0o600)];
    const close = () => { for (const fd of fds) { try { closeSync(fd); } catch { /* closed */ } } };
    let child;
    try {
      const [program, ...args] = directCommand(spec.argv);
      child = spawn(program!, args, { cwd: spec.cwd, env: spec.env, detached: true, windowsHide: true, stdio: fds });
    } catch (error) {
      close();
      reject(error as Error);
      return;
    }
    const exited = new Promise<{ code: number | null }>((done) => child.once("exit", (code) => done({ code })));
    child.once("error", (error) => { close(); reject(error); });
    child.once("spawn", () => {
      close();
      child.unref();
      resolve({ pid: child.pid!, exited });
    });
  }),
  alive(pid, executable) {
    // EPERM is another user's process: never this kairosd's turn.
    try { process.kill(pid, 0); } catch { return false; }
    try { return runsExecutable(pid, directCommand([executable])[0]!); } catch { return false; } // Its .cmd file is gone.
  },
  kill(pid) {
    signalGroup(pid, "SIGTERM");
    setTimeout(() => signalGroup(pid, "SIGKILL"), KILL_GRACE_MS).unref();
  },
};
