// M7 names and locations (docs/modules/m7-library.md sections 2 and 4.1). An artifact's
// relative_path is a name inside its task, never a filesystem path the library writes to, but
// exports place files by it, so it must be a safe relative POSIX path.
import { join } from "node:path";

export const DIGEST = /^[0-9a-f]{64}$/;
export const MAX_NAME_BYTES = 255;

/** The reason a name is unsafe, or null when it is safe. */
export function unsafeName(name: unknown): string | null {
  if (typeof name !== "string" || name.length === 0) return "must be a nonempty string";
  if (Buffer.byteLength(name, "utf8") > MAX_NAME_BYTES) return `must be at most ${MAX_NAME_BYTES} bytes`;
  if (name.startsWith("/")) return "must be relative";
  if (name.includes("\\")) return "must use / as the separator";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(name)) return "must not contain control characters";
  for (const segment of name.split("/")) {
    if (segment === "") return "must not contain empty segments";
    if (segment === "." || segment === "..") return "must not contain . or .. segments";
  }
  return null;
}

/** `<root>/sha256/<first 2 hex>/<digest>` under the store root (`<support>/artifacts`). */
export function blobPath(root: string, digest: string): string {
  if (!DIGEST.test(digest)) throw new Error(`not a SHA-256 digest: ${digest.slice(0, 80)}`);
  return join(root, "sha256", digest.slice(0, 2), digest);
}

export function basenameOf(name: string): string {
  const parts = name.split("/");
  return parts[parts.length - 1]!;
}

const MEDIA: Readonly<Record<string, string>> = Object.freeze({
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  log: "text/plain",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  ts: "text/plain",
  tsx: "text/plain",
  json: "application/json",
  jsonl: "application/x-ndjson",
  csv: "text/csv",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  pdf: "application/pdf",
  zip: "application/zip",
  diff: "text/x-diff",
  patch: "text/x-diff",
});

/** The media type for a name's extension; `application/octet-stream` when unknown. */
export function mediaTypeFor(name: string): string {
  const base = basenameOf(name);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "application/octet-stream";
  return MEDIA[base.slice(dot + 1).toLowerCase()] ?? "application/octet-stream";
}

/** True for media types a viewer may show as text. */
export function isTextMediaType(type: string): boolean {
  return type.startsWith("text/") || type === "application/json" || type === "application/x-ndjson" || type === "application/xml" || type === "application/yaml" || type === "image/svg+xml";
}
