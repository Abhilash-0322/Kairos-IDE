// Focus Queue's project naming rules, shared by kairosd (placement, the project wizard's service)
// and the desktop renderer's wizard (KAI-110 lane 3). Pure and browser-safe: no Node imports.

/**
 * KAI-187: the built-in "All" project, Kairos's app-scope project (migration 0023). Every install
 * has it, listed first because project.list orders by id. Choosing it shows every project's tasks;
 * it also holds tasks that belong to no other project. Its data.md is the user scope.
 */
export const APP_PROJECT_ID = "00000000-0000-7000-8000-000000000000";
export const APP_PROJECT_NAME = "All";
export const isAppProject = (projectId: string | null | undefined): boolean => projectId === APP_PROJECT_ID;

/** Focus Queue's task prefix field: 2 to 5 letters, stored uppercase. */
export const TASK_PREFIX_INPUT = /^[A-Za-z]{2,5}$/;

/**
 * Focus Queue's `normalizedRemote`: `host/owner/repo`, lowercase, no scheme, user or `.git`.
 * scp-style `git@host:owner/repo` becomes ssh. Anything else (local paths, three-segment
 * paths, queries) is null, so it never matches.
 */
export function normalizeRemote(raw: string | null | undefined): string | null {
  let value = (raw ?? "").trim();
  if (value.length === 0) return null;
  if (!value.includes("://")) {
    const colon = value.indexOf(":");
    if (colon > 0 && value.slice(0, colon).includes("@")) value = `ssh://${value.slice(0, colon)}/${value.slice(colon + 1)}`;
  }
  if (!value.includes("://")) {
    // A local path is never a remote; WHATWG URL would read `https:///srv/x` as host `srv`.
    if (/^[/.~\\]/.test(value)) return null;
    value = `https://${value}`;
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol.toLowerCase())) return null;
  if (url.hostname.length === 0 || url.search !== "" || url.hash !== "") return null;
  let path: string;
  try {
    path = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, "");
  } catch {
    return null; // a malformed %-escape is not a remote
  }
  if (path.endsWith(".git")) path = path.slice(0, -4);
  const segments = path.split("/");
  if (segments.length !== 2 || segments.some((s) => s.length === 0) || path.includes(" ")) return null;
  return `${url.hostname.toLowerCase()}/${path.toLowerCase()}`;
}

/** A GitHub login (owner): letters, digits and hyphens, 39 at most, not starting with a hyphen. */
export const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

/** Focus Queue's `githubRepositoryName`: `name` or `owner/name`, from a bare name or a GitHub URL. */
export function githubRepositoryName(input: string): string | null {
  const value = input.trim();
  let name: string;
  if (value.includes(":") || value.includes("@") || value.toLowerCase().startsWith("github.com/")) {
    const normalized = normalizeRemote(value);
    if (normalized === null || !normalized.startsWith("github.com/")) return null;
    name = normalized.slice("github.com/".length);
  } else name = value;
  const parts = name.split("/");
  if (parts.length < 1 || parts.length > 2) return null;
  const repository = parts.at(-1)!;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(repository) || !/[\p{L}\p{N}]/u.test(repository)) return null;
  if (parts.length === 2 && !GITHUB_LOGIN.test(parts[0]!)) return null;
  return name;
}

/** Focus Queue's `githubSignInCommand(at:)`: the folder single-quoted for a POSIX shell. */
export function githubSignInCommand(directory: string): string {
  return `cd '${directory.replaceAll("'", "'\\''")}' && gh auth login --hostname github.com`;
}
