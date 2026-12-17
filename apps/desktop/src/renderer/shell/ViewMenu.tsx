// KAI-124 (the maintainer, 2026-12-03): the toolbar's View menu, a popover of view
// settings. It holds the Supervise multiplexer's panes-per-page limit now;
// further view options are added as sections of this menu.
import { useCallback, useSyncExternalStore } from "react";
import { MenuButton, type MenuItem } from "../queue/Menu.js";
import { TILES_PER_PAGE, TILES_PER_PAGE_CHOICES } from "../supervise/model.js";
import { viewPrefs, type ViewPrefs, type ViewPrefsStore } from "./view-prefs.js";

export function useViewPrefs(store: ViewPrefsStore = viewPrefs): ViewPrefs {
  return useSyncExternalStore(useCallback((notify: () => void) => store.subscribe(notify), [store]), () => store.current, () => store.current);
}

export function viewMenuItems(prefs: ViewPrefs, update: (patch: Partial<ViewPrefs>) => void): MenuItem[] {
  return [
    { kind: "section", label: "Supervise: most panes per page" },
    ...TILES_PER_PAGE_CHOICES.map((n): MenuItem => ({
      label: `${n} ${n === 1 ? "pane" : "panes"}`,
      checked: prefs.panesPerPage === n,
      ...(n === TILES_PER_PAGE ? { hint: "default" } : {}),
      onSelect: () => update({ panesPerPage: n }),
    })),
    { kind: "note", label: "More agents than this become page tabs." },
  ];
}

/** `extraItems` appends a section built when the menu opens (KAI-125: the Supervise page's layout). */
export function ViewMenu(props: { store?: ViewPrefsStore; extraItems?: () => MenuItem[] }) {
  const store = props.store ?? viewPrefs;
  // Items are built when the menu opens, so they read the store's current value.
  return (
    <MenuButton className="chrome view-menu" label="View ▾" ariaLabel="View options" title="View options: panes per page and other layout settings" align="end"
      items={() => [...viewMenuItems(store.current, (patch) => store.update(patch)), ...(props.extraItems?.() ?? [])]} />
  );
}
