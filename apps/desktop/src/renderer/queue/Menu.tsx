// A small popover menu for the rail (the `...` menu, priority and status
// badges, project switcher, sort). It opens only from a user click, closes on
// an outside click or Escape, and is fixed-positioned so the rail's scroll
// container never clips it.
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

export type MenuItem =
  | { kind?: "item"; label: string; onSelect: () => void; checked?: boolean; disabled?: boolean; danger?: boolean; hint?: string }
  | { kind: "section"; label: string }
  /** KAI-110 lane 4: plain text above the actions (a document's description). */
  | { kind: "note"; label: string }
  | { kind: "separator" };

const MENU_WIDTH = 220;

/** The next enabled item from `from` in direction `delta`, wrapping; -1 when none is enabled. */
export function nextEnabled(enabled: readonly boolean[], from: number, delta: 1 | -1): number {
  const n = enabled.length;
  for (let step = 1; step <= n; step += 1) {
    const i = (((from + delta * step) % n) + n) % n;
    if (enabled[i]) return i;
  }
  return -1;
}

/** Where the menu opens: below the trigger, flipped above or clamped when the window is too short. */
export function menuPosition(trigger: { left: number; right: number; top: number; bottom: number }, panelHeight: number, viewport: { width: number; height: number }, align: "start" | "end", width = MENU_WIDTH): { left: number; top: number } {
  const wanted = align === "end" ? trigger.right - width : trigger.left;
  const left = Math.max(8, Math.min(wanted, viewport.width - width - 8));
  let top = trigger.bottom + 4;
  if (top + panelHeight > viewport.height - 8) {
    const above = trigger.top - 4 - panelHeight;
    top = above >= 8 ? above : Math.max(8, viewport.height - 8 - panelHeight);
  }
  return { left, top };
}

/**
 * KAI-110 lane 4: with onPrimary, a click runs it and the menu opens only on
 * right-click (Focus Queue's step marker: click advances, the context menu
 * offers "Mark incomplete").
 */
export function MenuButton(props: { label: ReactNode; ariaLabel: string; className?: string; title?: string; disabled?: boolean; align?: "start" | "end"; items: () => MenuItem[]; onPrimary?: () => void; role?: "tab"; selected?: boolean }) {
  const [at, setAt] = useState<null | { left: number; top: number; trigger: DOMRect; measured: boolean }>(null);
  const button = useRef<HTMLButtonElement | null>(null);
  const panel = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (at === null) return;
    const outside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (panel.current?.contains(target) || button.current?.contains(target)) return;
      setAt(null);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") { setAt(null); button.current?.focus(); } };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", outside); document.removeEventListener("keydown", escape); };
  }, [at]);
  const toggle = (event: ReactMouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (at !== null) { setAt(null); return; }
    if (props.onPrimary !== undefined && event.type === "click") { props.onPrimary(); return; }
    if (event.type === "contextmenu") event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    setAt({ ...menuPosition(rect, 0, { width: window.innerWidth, height: window.innerHeight }, props.align ?? "start"), trigger: rect, measured: false });
  };
  // The focused item goes away with the menu, so the button gets the focus back first: a field or
  // dialog that the choice opens can then still take it.
  const choose = (onSelect: () => void) => {
    button.current?.focus();
    setAt(null);
    onSelect();
  };
  // Measure once mounted, then place it so it fits the window, and put focus
  // on the first enabled item (the user opened it; arrows move from there).
  useLayoutEffect(() => {
    if (at === null || at.measured || panel.current === null) return;
    const height = panel.current.getBoundingClientRect().height;
    setAt({ ...menuPosition(at.trigger, height, { width: window.innerWidth, height: window.innerHeight }, props.align ?? "start"), trigger: at.trigger, measured: true });
    panel.current.querySelector<HTMLButtonElement>(".fq-menu-item:not(:disabled)")?.focus();
  }, [at, props.align]);
  const keys = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const items = [...(panel.current?.querySelectorAll<HTMLButtonElement>(".fq-menu-item") ?? [])];
    if (items.length === 0) return;
    const enabled = items.map((item) => !item.disabled);
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (event.key === "ArrowDown") next = nextEnabled(enabled, current, 1);
    else if (event.key === "ArrowUp") next = nextEnabled(enabled, current === -1 ? 0 : current, -1);
    else if (event.key === "Home") next = nextEnabled(enabled, -1, 1);
    else if (event.key === "End") next = nextEnabled(enabled, items.length, -1);
    else if (event.key === "Tab") { setAt(null); return; }
    else return;
    event.preventDefault();
    if (next >= 0) items[next]!.focus();
  };
  return (
    <>
      <button ref={button} type="button" className={`fq-menu-button${props.className ? ` ${props.className}` : ""}`} aria-label={props.ariaLabel} aria-haspopup="menu" aria-expanded={at !== null} title={props.title} disabled={props.disabled} onClick={toggle}
        {...(props.role !== undefined ? { role: props.role, "aria-selected": props.selected === true } : {})}
        {...(props.onPrimary !== undefined ? { onContextMenu: toggle } : {})}>
        {props.label}
      </button>
      {at !== null ? (
        <div ref={panel} className="fq-menu" role="menu" style={{ left: at.left, top: at.top, width: MENU_WIDTH }} onClick={(event) => event.stopPropagation()} onKeyDown={keys}>
          {props.items().map((item, i) =>
            item.kind === "separator" ? <div key={i} className="fq-menu-separator" role="separator" />
            : item.kind === "section" ? <div key={i} className="fq-menu-section">{item.label}</div>
            : item.kind === "note" ? <div key={i} className="fq-menu-note">{item.label}</div>
            : (
              <button key={i} type="button" role="menuitemcheckbox" aria-checked={item.checked === true} className={`fq-menu-item${item.danger ? " danger" : ""}`} disabled={item.disabled}
                onClick={() => choose(item.onSelect)}>
                <span className="fq-menu-check">{item.checked ? "✓" : ""}</span>
                <span className="fq-menu-label">{item.label}</span>
                {item.hint !== undefined ? <span className="fq-menu-hint">{item.hint}</span> : null}
              </button>
            ))}
        </div>
      ) : null}
    </>
  );
}
