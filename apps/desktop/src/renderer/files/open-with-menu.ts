// KAI-338: builds macOS-style right-click "Open with" menu items for Review's
// FileTreePanel and ChangesPanel, reusing queue/Menu.tsx's ContextMenu.
import { uuidv7 } from "../uuid.js";
import { errorCode, errorDetails, errorMessage, listOpenWithApps, openFile, type FileOpenTarget, type OpenWithApp } from "../api/files.js";
import type { KairosBridge } from "../bridge.js";
import type { MenuItem } from "../queue/Menu.js";
import { isMissingService } from "../viewers/service-note.js";

export type OpenWithMenuState = {
  x: number;
  y: number;
  target: FileOpenTarget;
  name: string;
  isDir: boolean;
  /** null while Launch Services query is in flight. */
  apps: OpenWithApp[] | null;
};

/** Opens a file or reveals it via `file.open`; returns null on success or `{ notOpenable, message }`. */
export async function runFileOpen(
  bridge: Pick<KairosBridge, "ksp">,
  target: FileOpenTarget,
  name: string,
  action: "open" | "reveal",
  app?: string,
): Promise<{ ok: true } | { ok: false; notOpenable: boolean; message: string }> {
  try {
    await openFile(bridge, uuidv7(), target, action, app);
    return { ok: true };
  } catch (error) {
    if (action === "open" && app === undefined && errorCode(error) === "E_INVALID_ARGUMENT" && errorDetails(error)["reason"] === "not_openable") {
      return { ok: false, notOpenable: true, message: `${name} is not auto-opened; pick an app in Open With or reveal it in Finder.` };
    }
    return {
      ok: false,
      notOpenable: false,
      message: isMissingService(error) ? "Open With needs the updated Kairos service." : `Could not ${action} ${name}: ${errorMessage(error)}`,
    };
  }
}

export async function copyFilePath(text: string): Promise<void> {
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    // Clipboard is best-effort.
  }
}

export function buildOpenWithMenuItems(opts: {
  state: OpenWithMenuState;
  primaryLabel?: string;
  onPrimary?: () => void;
  onOpen: (action: "open" | "reveal", app?: string) => void;
  copyText: string;
}): MenuItem[] {
  const { state, primaryLabel, onPrimary, onOpen, copyText } = opts;
  const items: MenuItem[] = [];
  if (onPrimary !== undefined && primaryLabel !== undefined) {
    items.push({ label: primaryLabel, onSelect: onPrimary });
  }
  if (!state.isDir) {
    const defaultApp = state.apps?.find((a) => a.is_default) ?? null;
    items.push({
      label: defaultApp !== null ? `Open in ${defaultApp.name}` : "Open in default app",
      onSelect: () => onOpen("open", defaultApp?.path),
    });
    items.push({ kind: "separator" });
    items.push({ kind: "section", label: "Open with" });
    if (state.apps === null) {
      items.push({ kind: "note", label: "Loading apps…" });
    } else if (state.apps.length === 0) {
      items.push({ kind: "note", label: "No apps reported by macOS" });
    } else {
      for (const app of state.apps) {
        items.push({
          label: app.name,
          checked: app.is_default,
          ...(app.is_default ? { hint: "Default" } : {}),
          onSelect: () => onOpen("open", app.path),
        });
      }
    }
    items.push({ kind: "separator" });
  }
  items.push({ label: "Reveal in Finder", onSelect: () => onOpen("reveal") });
  items.push({ label: "Copy path", onSelect: () => void copyFilePath(copyText) });
  return items;
}

export function fetchMenuApps(bridge: Pick<KairosBridge, "ksp">, target: FileOpenTarget): Promise<OpenWithApp[]> {
  return listOpenWithApps(bridge, target).then((res) => res.apps, () => []);
}
