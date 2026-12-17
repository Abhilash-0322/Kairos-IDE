// KAI-187: the queue sort follows the shown scope. Projects share one remembered sort; All, the
// app-scope project, keeps its own, Priority by default, so switching between them keeps each.
import { useCallback, useState } from "react";
import { isAppProject } from "@kairos/domain/project-rules";
import { rememberedSort, rememberSort, type SortMode, type SortScope } from "./queue-view.js";

export const sortScopeOf = (projectId: string | null): SortScope => (isAppProject(projectId) ? "all" : "project");

export function useScopedSort(selectedProjectId: string | null): [SortMode, (mode: SortMode) => void] {
  const scope = sortScopeOf(selectedProjectId);
  const [sorts, setSorts] = useState<Record<SortScope, SortMode>>(() => ({ project: rememberedSort("project"), all: rememberedSort("all") }));
  const setSort = useCallback((mode: SortMode) => {
    setSorts((shown) => ({ ...shown, [scope]: mode }));
    rememberSort(mode, scope);
  }, [scope]);
  return [sorts[scope], setSort];
}
