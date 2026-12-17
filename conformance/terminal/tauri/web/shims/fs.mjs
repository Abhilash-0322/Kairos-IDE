// node:fs for the job modules: reads come from the corpus files Vite bundled
// at build time, so the page never touches the disk. Writes are refused.
import { Buffer } from "./buffer.mjs";

const files = import.meta.glob("../../../corpus/*.json", { query: "?raw", import: "default", eager: true });
const byName = new Map(Object.entries(files).map(([path, text]) => [path.slice(path.lastIndexOf("/") + 1), text]));

function lookup(path) {
  const name = String(path).slice(String(path).lastIndexOf("/") + 1);
  if (!byName.has(name)) throw new Error(`fs shim: ${name} is not a bundled corpus file`);
  return byName.get(name);
}

// run.mjs --fixtures limits the corpus index the jobs see, so the long parity
// job can run in chunks. The job code is unchanged; only index.json is filtered.
function filtered(name, text) {
  const only = globalThis.__KAI_HARNESS?.fixtures;
  if (name !== "index.json" || !Array.isArray(only)) return text;
  const index = JSON.parse(text);
  const known = new Set(index.fixtures.map((f) => f.file));
  for (const file of only) if (!known.has(file)) throw new Error(`fs shim: --fixtures names ${file}, which index.json lacks`);
  return JSON.stringify({ ...index, fixtures: index.fixtures.filter((f) => only.includes(f.file)) });
}

export function readFileSync(path, encoding) {
  const text = filtered(String(path).slice(String(path).lastIndexOf("/") + 1), lookup(path));
  const enc = typeof encoding === "object" ? encoding?.encoding : encoding;
  return enc ? Buffer.from(text, "utf8").toString(enc) : Buffer.from(text, "utf8");
}

export const existsSync = (path) => byName.has(String(path).slice(String(path).lastIndexOf("/") + 1));

export function writeFileSync() {
  throw new Error("fs shim: the WKWebView harness cannot write files; run.mjs writes --out");
}

export const bundledCorpusNames = () => [...byName.keys()].sort();
