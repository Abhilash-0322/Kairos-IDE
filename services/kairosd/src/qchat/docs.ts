// KAI-154: the documentation links a QChat turn gets ("very quick access to all documentation"): each
// project's Kairos folder (<support>/projects/<id>/, where the master plan, PRD, devplan, and
// contracts live), and its repository's README and docs/ tree. Paths only: the turn reads what a
// question needs. Bounded, sorted, and cached briefly, since every turn asks.
import { readdirSync, statSync } from "node:fs";
import { basename, join, relative } from "node:path";
import type { QChatDocLink } from "@kairos/domain/qchat";

const DOC_FILE = /\.(md|markdown|txt|pdf|html)$/i;
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", "target", ".worktrees", "vendor", "artifacts"]);
const PER_ROOT = 40;
const MAX_DEPTH = 3;
const CACHE_MS = 30_000;

const listDir = (dir: string): string[] => {
  try { return readdirSync(dir).sort(); } catch { return []; }
};
const isDir = (path: string): boolean => { try { return statSync(path).isDirectory(); } catch { return false; } };
const isFile = (path: string): boolean => { try { return statSync(path).isFile(); } catch { return false; } };

/** Document files under `dir`, breadth first, at most `limit`. */
function walk(dir: string, limit: number): string[] {
  const out: string[] = [];
  let level = [dir];
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0 && out.length < limit; depth += 1) {
    const next: string[] = [];
    for (const folder of level) {
      for (const name of listDir(folder)) {
        if (name.startsWith(".")) continue;
        const path = join(folder, name);
        if (isDir(path)) { if (!SKIP_DIRS.has(name)) next.push(path); continue; }
        if (DOC_FILE.test(name)) out.push(path);
        if (out.length >= limit) return out;
      }
    }
    level = next;
  }
  return out;
}

export interface DocProject { project_id: string; name: string; repository: string | null }

/** The links for some projects: Kairos's project folder first, then the repository's README and docs. */
export function projectDocLinks(support: string, projects: readonly DocProject[]): QChatDocLink[] {
  const links: QChatDocLink[] = [];
  for (const project of projects) {
    const folder = join(support, "projects", project.project_id);
    for (const path of walk(folder, PER_ROOT)) {
      links.push({ title: relative(folder, path), path, scope: `${project.name}: Kairos project folder` });
    }
    if (project.repository === null) continue;
    const scope = `${project.name}: repository ${basename(project.repository)}`;
    for (const name of ["README.md", "AGENTS.md", "CLAUDE.md", "plan.md", "prd.md"]) {
      const path = join(project.repository, name);
      if (isFile(path)) links.push({ title: name, path, scope });
    }
    const docs = join(project.repository, "docs");
    for (const path of walk(docs, PER_ROOT)) links.push({ title: `docs/${relative(docs, path)}`, path, scope });
  }
  return links;
}

/** projectDocLinks with a short cache per project set. */
export function docLinkCache(support: string, now: () => number = Date.now): (projects: readonly DocProject[]) => QChatDocLink[] {
  const cache = new Map<string, { at: number; links: QChatDocLink[] }>();
  return (projects) => {
    const key = projects.map((p) => `${p.project_id}:${p.repository ?? ""}`).join("|");
    const hit = cache.get(key);
    if (hit !== undefined && now() - hit.at < CACHE_MS) return hit.links;
    const links = projectDocLinks(support, projects);
    cache.set(key, { at: now(), links });
    if (cache.size > 16) cache.delete(cache.keys().next().value!);
    return links;
  };
}
