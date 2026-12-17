// The two macOS LaunchAgents (M13 section 6.1), shared by the CLI installer
// (scripts/install-cli.mjs) and the app payload's kairos-services
// (scripts/kairos-services.mjs). It imports only node: modules, so the payload
// can ship it beside kairos-services as one file.
import { join } from "node:path";

export const LABELS = { coordinator: "io.github.haelyra.kairos.kairosd", host: "io.github.haelyra.kairos.kairos-pty" };

// KAI-113: macOS privacy (TCC) keys an unbundled program by its absolute path,
// and an ad-hoc signature pins it to its CDHash. A program inside
// runtime/cli-<commit>/ is therefore a new "Files & Folders" entry on every
// install. With `stable`, each unit's program is a copy at a fixed path instead:
// <support>/exec/kairosd (the pinned Node) and <support>/exec/kairos-pty. The
// file name is what System Settings shows. Children (Git, workers, the host's
// model) inherit their launchd program's TCC identity, so only these two count.
export const STABLE_EXEC = { coordinator: "kairosd", host: "kairos-pty" };
export const stableExecDir = (support) => join(support, "exec");
export const stableProgram = (unit, support) => join(stableExecDir(support), STABLE_EXEC[unit]);

const xml = (text) => String(text).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** Labels under another prefix. Drills use a throwaway prefix so they never touch the user's units. */
export function labelsFor(prefix) {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*[A-Za-z0-9]$/.test(prefix ?? "")) throw new Error(`Unsafe launchd label prefix: ${prefix}`);
  return { coordinator: `${prefix}.kairosd`, host: `${prefix}.kairos-pty` };
}

export function servicePlist(unit, runtime, support, labels = LABELS, { stable = false } = {}) {
  if (!Object.hasOwn(LABELS, unit)) throw new Error(`Unknown service ${unit}`);
  const coordinator = unit === "coordinator";
  const node = join(runtime, "node/bin/node");
  const program = stable ? stableProgram(unit, support) : coordinator ? node : join(runtime, "kairos-pty/kairos-pty");
  const args = coordinator ? [program, join(runtime, "kairosd/main.js"), "--support", support] : [program, "--endpoint", join(support, "run/pty.sock"), "--token-file", join(support, "run/pty.token"), "--model", "process", "--model-entry", join(runtime, "kairos-term/main.js"), "--node-path", node, "--log-file", join(support, "logs/kairos-pty.log")];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${labels[unit]}</string>
<key>ProgramArguments</key><array>${args.map((arg) => `<string>${xml(arg)}</string>`).join("")}</array>
<key>RunAtLoad</key><${coordinator ? "true" : "false"}/>
<key>KeepAlive</key>${coordinator ? "<dict><key>SuccessfulExit</key><false/></dict><key>ThrottleInterval</key><integer>5</integer>" : "<false/>"}
${coordinator ? `<key>EnvironmentVariables</key><dict><key>KAIROS_PTY_LAUNCHD_LABEL</key><string>${labels.host}</string></dict>` : ""}
<key>ProcessType</key><string>Interactive</string><key>LimitLoadToSessionType</key><string>Aqua</string>
<key>StandardErrorPath</key><string>${xml(join(support, "logs", coordinator ? "kairosd.stderr.log" : "kairos-pty.stderr.log"))}</string>
</dict></plist>\n`;
}
