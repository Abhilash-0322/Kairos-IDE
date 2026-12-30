// KAI-338: macOS Launch Services "Open With" query for `file.open_with_apps` and
// `.app` bundle validation for `file.open`'s explicit `app` parameter.
// Uses /usr/bin/osascript -l JavaScript with argv (no shell interpolation).
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { kspError } from "@kairos/ksp/ksp";
import { failWith } from "../ksp/handlers.js";

export type OpenWithApp = {
  name: string;
  path: string;
  is_default: boolean;
};

export type OpenWithResult = {
  default_app: string | null;
  apps: OpenWithApp[];
};

export type OpenWithQuery = (absPath: string) => Promise<OpenWithResult>;

const JXA_OPEN_WITH = `function run(argv) {
  ObjC.import("AppKit");
  var path = argv[0];
  var ws = $.NSWorkspace.sharedWorkspace;
  var url = $.NSURL.fileURLWithPath(ObjC.unwrap($.NSString.stringWithString(path)));
  var def = ws.URLForApplicationToOpenURL(url);
  var all = ws.URLsForApplicationsToOpenURL(url);
  var defPath = def.isNil() ? null : ObjC.unwrap(def.path);
  var seen = {};
  var apps = [];
  if (!all.isNil()) {
    for (var i = 0; i < all.count; i++) {
      var u = all.objectAtIndex(i);
      var p = ObjC.unwrap(u.path);
      if (!p || seen[p]) continue;
      seen[p] = true;
      var name = ObjC.unwrap(u.lastPathComponent).replace(/\\.app$/i, "");
      apps.push({ name: name, path: p, is_default: defPath !== null && p === defPath });
    }
  }
  return JSON.stringify({ default_app: defPath, apps: apps });
}`;

/** Queries macOS Launch Services for apps that can open `absPath` (and the default). */
export const queryOpenWithApps: OpenWithQuery = (absPath) => {
  if (process.platform !== "darwin") return Promise.resolve({ default_app: null, apps: [] });
  return new Promise((done) => {
    execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", JXA_OPEN_WITH, "--", absPath], { timeout: 5_000, maxBuffer: 512 * 1024 }, (error, stdout) => {
      if (error !== null) return done({ default_app: null, apps: [] });
      try {
        const parsed = JSON.parse(stdout) as { default_app?: unknown; apps?: unknown };
        const defaultApp = typeof parsed.default_app === "string" ? parsed.default_app : null;
        const apps: OpenWithApp[] = [];
        if (Array.isArray(parsed.apps)) {
          for (const item of parsed.apps) {
            if (typeof item !== "object" || item === null) continue;
            const rec = item as { name?: unknown; path?: unknown; is_default?: unknown };
            if (typeof rec.name === "string" && rec.name !== "" && typeof rec.path === "string" && rec.path.startsWith("/")) {
              apps.push({ name: rec.name, path: rec.path, is_default: rec.is_default === true });
            }
            if (apps.length >= 40) break;
          }
        }
        apps.sort((a, b) => (a.is_default === b.is_default ? a.name.localeCompare(b.name) : a.is_default ? -1 : 1));
        done({ default_app: defaultApp, apps });
      } catch {
        done({ default_app: null, apps: [] });
      }
    });
  });
};

/** Validates that `rawApp` points to an existing macOS `.app` bundle directory. */
export async function validateAppPath(rawApp: string): Promise<string> {
  if (rawApp === "" || !rawApp.startsWith("/") || rawApp.includes("\0") || rawApp.includes("\\")) {
    return failWith(kspError("E_INVALID_ARGUMENT", "app must be an absolute path to a .app bundle", { reason: "invalid_app" }));
  }
  let real: string;
  try {
    real = await realpath(rawApp);
    const stat = await lstat(real);
    if (!stat.isDirectory() || !real.toLowerCase().endsWith(".app")) {
      return failWith(kspError("E_INVALID_ARGUMENT", "app must be an existing .app bundle directory", { reason: "invalid_app" }));
    }
  } catch {
    return failWith(kspError("E_NOT_FOUND", `application bundle not found: ${rawApp}`, { reason: "app_not_found" }));
  }
  return real;
}
