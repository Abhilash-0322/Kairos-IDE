// M18 link policy (KAI-091 Lane 4). A document link either opens another
// Markdown file in the same root through openDocument, scrolls to a heading
// in the same document, or stays inert text with its URL shown. Nothing ever
// navigates the webview: no scheme (http, javascript, file, data) is followed,
// and absolute paths stay inert because roots only take relative paths.
import { isMarkdownPath, isSafeRelativePath } from "../workbench/panels.js";

export type LinkTarget =
  | { kind: "document"; path: string; fragment: string | null }
  | { kind: "anchor"; slug: string }
  | { kind: "inert"; url: string };

function dirname(path: string): string[] {
  const parts = path.split("/");
  parts.pop();
  return parts.filter((p) => p !== "");
}

export function classifyLink(href: string, documentPath: string): LinkTarget {
  const url = href.trim();
  const inert: LinkTarget = { kind: "inert", url };
  if (url === "") return inert;
  if (url.startsWith("#")) {
    try {
      const slug = decodeURIComponent(url.slice(1)).toLowerCase();
      return slug === "" ? inert : { kind: "anchor", slug };
    } catch {
      return inert;
    }
  }
  // Any scheme (javascript:, http:, file:, data:, mailto:), protocol-relative
  // and absolute paths, and backslash paths are never followed.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("/") || url.includes("\\")) return inert;
  for (let k = 0; k < url.length; k += 1) {
    const code = url.charCodeAt(k);
    if (code < 0x20 || code === 0x7f) return inert;
  }
  const hash = url.indexOf("#");
  const beforeHash = hash < 0 ? url : url.slice(0, hash);
  const fragment = hash < 0 ? null : url.slice(hash + 1);
  const query = beforeHash.indexOf("?");
  const rawPath = query < 0 ? beforeHash : beforeHash.slice(0, query);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return inert;
  }
  if (!isMarkdownPath(decoded) || decoded.includes("\\") || decoded.startsWith("/")) return inert;
  const parts = dirname(documentPath);
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return inert; // would leave the root
      parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const path = parts.join("/");
  if (!isSafeRelativePath(path)) return inert;
  let frag: string | null = null;
  if (fragment !== null && fragment !== "") {
    try { frag = decodeURIComponent(fragment).toLowerCase(); } catch { frag = null; }
  }
  return { kind: "document", path, fragment: frag };
}
