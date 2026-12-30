// Hands a file, a folder, or a URL to the desktop, without a shell. macOS uses
// /usr/bin/open, Linux xdg-open, and Windows its own URL handler and Explorer.
import { execFile } from "node:child_process";
import { posix, win32 } from "node:path";

export type OpenRequest = { action: "open" | "reveal"; target: string; app?: string };
export type OpenCommand = {
  file: string;
  args: string[];
  /** Windows only: the arguments are already quoted the way the program reads them. */
  verbatim: boolean;
  /** Explorer answers exit code 1 even when it opened the window. */
  ignoreExitCode: boolean;
};

/** The program and arguments that open or reveal `target`, an absolute path or a URL. */
export function openCommand({ action, target, app }: OpenRequest, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): OpenCommand {
  if (platform === "darwin") {
    if (action === "reveal") return { file: "/usr/bin/open", args: ["-R", target], verbatim: false, ignoreExitCode: false };
    return { file: "/usr/bin/open", args: app !== undefined ? ["-a", app, target] : [target], verbatim: false, ignoreExitCode: false };
  }
  if (platform === "win32") {
    // `"` cannot be in a Windows path, and a URL has it percent-encoded; refuse it, because these arguments are passed as written.
    if (target.includes('"')) throw new Error("the path or address contains a quote");
    const root = env["SystemRoot"] ?? "C:\\Windows";
    if (action === "reveal") return { file: win32.join(root, "explorer.exe"), args: [`/select,"${target}"`], verbatim: true, ignoreExitCode: true };
    return { file: win32.join(root, "System32", "rundll32.exe"), args: ["url.dll,FileProtocolHandler", target], verbatim: true, ignoreExitCode: false };
  }
  // xdg-open has no "reveal"; the containing folder is the closest.
  return { file: "xdg-open", args: [action === "reveal" ? posix.dirname(target) : target], verbatim: false, ignoreExitCode: false };
}

/** Runs it; resolves when the opener exits. */
export function openExternal(request: OpenRequest): Promise<void> {
  return new Promise((done, fail) => {
    const command = openCommand(request);
    execFile(command.file, command.args, { timeout: 15_000, windowsVerbatimArguments: command.verbatim }, (error) => {
      const exited = typeof (error as { code?: unknown } | null)?.code === "number";
      if (error === null || (command.ignoreExitCode && exited)) done();
      else fail(error);
    });
  });
}
