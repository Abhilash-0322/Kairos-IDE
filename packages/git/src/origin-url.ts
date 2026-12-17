// M21 section 9 (KAI-193 L2): one spelling per repository origin, so a clone on one Mac matches the
// same repository on another. Shared by the repo installer (L2), the sync catalog (L1), and
// agents on another Mac (L5).

/**
 * `host/owner/repo` for a Git origin URL, or null when it is not one (a local path, a bare word).
 * The host is lowercase; scheme, user, port, `.git`, and slashes at either end are dropped, so the
 * https, ssh, and scp forms of a URL agree. On github.com, whose owner and repository names ignore
 * case, the whole key is lowercase; other hosts keep the path's case. A key is for comparing only:
 * show the user the origin URL itself.
 */
export function normalizeOriginUrl(url: string): string | null {
  const text = url.trim();
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(text);
  const full = /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/.exec(text);
  const m = full ?? (text.includes("://") ? null : scp);
  if (m === null) return null;
  const host = m[1]!.toLowerCase();
  const path = m[2]!.replace(/\/+$/, "").replace(/\.git$/, "").replace(/^\/+/, "");
  if (path === "" || path.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  return host === "github.com" ? `${host}/${path.toLowerCase()}` : `${host}/${path}`;
}
