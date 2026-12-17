// KAI-110 lane 1: Focus Queue's launch-brief lines (TaskContext.swift `developmentProcessLines`
// and `planningGuidelineLines`) appended to an agent's launch context. Wraps the selector context
// source (launch/context.ts); `characters` and `estimated_tokens` are recomputed from the final
// text. The process line is at most one, and none for a task linked outside the process.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { characters, estimateTokens } from "@kairos/context";
import { GUIDELINE_DIRECTORY_NAME, currentTaskKey, developmentProcessLines, planningGuidelineLines, type DevelopmentProcess } from "@kairos/domain/development";
import type { ContextSource, LaunchContextBlock } from "../launch/pipeline.js";

/** The lines for one task, or none when the project has no enabled process. */
export function developmentBriefLines(process: DevelopmentProcess | null, taskKey: string, support: string): string[] {
  if (process === null || !process.enabled) return [];
  // Lane 2 installs the bundled guidelines here; Focus Queue omits the pointer when installing fails.
  const guidelines = join(support, GUIDELINE_DIRECTORY_NAME);
  return [
    ...developmentProcessLines(process, taskKey),
    ...(existsSync(guidelines) ? planningGuidelineLines(process, taskKey, guidelines) : []),
  ];
}

/** Appends `lines` to a launch context block, keeping its selector metadata and recounting its size. */
export function appendBriefLines<T extends LaunchContextBlock>(block: T, lines: readonly string[]): T {
  if (lines.length === 0) return block;
  const text = block.text === "" ? `${lines.join("\n")}\n` : `${block.text.replace(/\n*$/, "\n")}\n${lines.join("\n")}\n`;
  const count = characters(text);
  return { ...block, text, characters: count, estimated_tokens: estimateTokens(count) };
}

/** Wraps a context source so a task of an enabled process gets Focus Queue's brief lines. */
/**
 * `load` returns the process on current keys (DevelopmentStore.load); `keyAliases` (KAI-156 lane F)
 * maps a former task key to its current one, so a launch that names ECC-001 gets ECX-001's lines.
 */
export function withDevelopmentBrief<S extends ContextSource>(source: S, load: (projectId: string) => Promise<DevelopmentProcess | null>, support: string, trace: (event: string, fields: object) => void = () => {},
  keyAliases?: (projectId: string) => Promise<ReadonlyMap<string, string>>): S {
  const wrapped = async (input: Parameters<ContextSource>[0]) => {
    const block = await source(input);
    if (input.project_id === null) return block;
    let process: DevelopmentProcess | null = null;
    let taskKey = input.task_key;
    try {
      process = await load(input.project_id);
      if (keyAliases !== undefined) taskKey = currentTaskKey(await keyAliases(input.project_id), taskKey);
    } catch (error) {
      // A malformed or redirected file never blocks a launch; Focus Queue reads it as absent.
      trace("development.brief_skipped", { project_id: input.project_id, message: (error as Error).message.slice(0, 200) });
      return block;
    }
    return appendBriefLines(block, developmentBriefLines(process, taskKey, support));
  };
  return wrapped as S;
}
