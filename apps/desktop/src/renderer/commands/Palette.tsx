// KAI-091 lane 10: the Cmd+K palette. One search field over commands, open panels, agents,
// and tasks, operated entirely from the keyboard: type to filter, Up and Down (or Ctrl+P
// and Ctrl+N) to move, Enter to run, Escape to close. It takes focus only because the user
// opened it, and the host returns focus to where it was on close (M14 focus rules B).
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { composing } from "./keyboard.js";
import { GROUP_LABELS, firstEnabled, highlightRuns, moveSelection, rankItems, type PaletteItem, type RankedItem } from "./palette-model.js";

export type PaletteProps = {
  items: readonly PaletteItem[];
  /** Runs the item (the host closes the palette and restores focus first). */
  onRun: (item: PaletteItem) => void;
  onClose: () => void;
  initialQuery?: string;
};

export type PaletteKeyAction = "down" | "up" | "run" | "close" | "trap";

/**
 * What a key in the palette field does, or null to leave it to the field (typing). An IME's
 * keys belong to its composition: WKWebView sends the committing Enter with keyCode 229 and
 * isComposing false, so both are checked (review fix).
 */
export function paletteKey(input: { key: string; ctrlKey: boolean; metaKey: boolean; isComposing?: boolean; keyCode?: number }): PaletteKeyAction | null {
  if (composing(input)) return null;
  if (input.key === "ArrowDown" || (input.ctrlKey && !input.metaKey && input.key === "n")) return "down";
  if (input.key === "ArrowUp" || (input.ctrlKey && !input.metaKey && input.key === "p")) return "up";
  if (input.key === "Enter") return "run";
  if (input.key === "Escape") return "close";
  if (input.key === "Tab") return "trap";
  return null;
}

function Title(props: { item: RankedItem }) {
  return <>{highlightRuns(props.item.title, props.item.titleIndices).map((run, i) => run.hit ? <mark key={i}>{run.text}</mark> : <span key={i}>{run.text}</span>)}</>;
}

export function Palette(props: PaletteProps) {
  const [query, setQuery] = useState(props.initialQuery ?? "");
  const ranked = useMemo(() => rankItems(props.items, query), [props.items, query]);
  const [selected, setSelected] = useState(() => firstEnabled(ranked));
  const list = useRef<HTMLUListElement>(null);
  const current = selected >= 0 && selected < ranked.length ? ranked[selected] : undefined;

  useLayoutEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${selected}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);

  const runItem = (item: RankedItem | undefined) => {
    if (item === undefined || !item.enabled) return;
    props.onRun(item);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    const action = paletteKey({ key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing, keyCode: e.nativeEvent.keyCode });
    if (action === null) return;
    e.preventDefault();
    if (action === "down" || action === "up") setSelected((at) => moveSelection(ranked, at, action === "down" ? 1 : -1));
    else if (action === "run") runItem(current);
    else if (action === "close") { e.stopPropagation(); props.onClose(); }
    // "trap": Tab keeps focus in the palette until it closes.
  };

  return (
    <div className="cmd-scrim" role="presentation" onMouseDown={(e) => { if (e.target === e.currentTarget) { e.preventDefault(); props.onClose(); } }}>
      <div className="cmd-palette" role="dialog" aria-modal="true" aria-label="Command palette">
        <input
          className="cmd-input"
          type="text"
          role="combobox"
          aria-expanded="true"
          aria-controls="cmd-list"
          aria-activedescendant={current === undefined ? undefined : `cmd-item-${selected}`}
          placeholder="Search commands, tasks, agents, and open panels"
          value={query}
          autoFocus
          spellCheck={false}
          autoComplete="off"
          onChange={(e) => { setQuery(e.target.value); setSelected(firstEnabled(rankItems(props.items, e.target.value))); }}
          onKeyDown={onKeyDown}
        />
        <ul className="cmd-list" id="cmd-list" role="listbox" ref={list} aria-label="Results">
          {ranked.length === 0 ? <li className="cmd-empty">No matches</li> : null}
          {ranked.map((item, index) => {
            const header = index === 0 || ranked[index - 1]!.group !== item.group ? GROUP_LABELS[item.group] : null;
            return [
              header !== null && query.trim() === "" ? <li key={`h-${item.group}`} className="cmd-group" role="presentation">{header}</li> : null,
              <li
                key={item.id}
                id={`cmd-item-${index}`}
                data-index={index}
                data-item-id={item.id}
                role="option"
                aria-selected={index === selected}
                aria-disabled={!item.enabled}
                className={`cmd-item cmd-${item.group}${index === selected ? " selected" : ""}${item.enabled ? "" : " disabled"}`}
                onMouseMove={() => { if (item.enabled && index !== selected) setSelected(index); }}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => runItem(item)}
              >
                <span className="cmd-item-main">
                  <span className="cmd-item-title"><Title item={item} /></span>
                  {item.detail !== null ? <span className="cmd-item-detail">{item.detail}</span> : null}
                </span>
                {query.trim() !== "" ? <span className="cmd-item-kind">{GROUP_LABELS[item.group]}</span> : null}
                {item.shortcut !== undefined ? <kbd className="cmd-kbd">{item.shortcut}</kbd> : null}
              </li>,
            ];
          })}
        </ul>
        <div className="cmd-footer" aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> move <kbd>↵</kbd> run <kbd>esc</kbd> close</div>
      </div>
    </div>
  );
}
