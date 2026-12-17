// node:path (posix join, dirname, basename) for the job modules.
export function join(...parts) {
  const joined = parts.filter((p) => p !== "").join("/");
  const out = [];
  for (const seg of joined.split("/")) {
    if (seg === "..") out.pop();
    else if (seg !== "." && seg !== "") out.push(seg);
  }
  return `${joined.startsWith("/") ? "/" : ""}${out.join("/")}`;
}
export const dirname = (p) => p.slice(0, Math.max(p.lastIndexOf("/"), 0)) || "/";
export const basename = (p) => p.slice(p.lastIndexOf("/") + 1);
export default { join, dirname, basename };
