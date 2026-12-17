// Windows spells PATH "Path" and has USERPROFILE instead of HOME. process.env ignores
// the case of a name, but a copy of it does not, and kairosd passes copies around.

/** Renames PATH and fills HOME, in place. Children then get the same two names. */
export function normalizeWindowsEnvironment(env: Record<string, string | undefined>): void {
  const key = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
  if (key !== undefined && key !== "PATH") {
    const path = env[key];
    delete env[key]; // First, or Windows keeps the old spelling.
    env["PATH"] = path;
  }
  if (!env["HOME"] && env["USERPROFILE"]) env["HOME"] = env["USERPROFILE"];
}
