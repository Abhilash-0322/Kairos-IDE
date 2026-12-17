// KAI-240: the toolbar's "⋯" menu. It shows only while the bar hides something (toolbar-fit.ts), and
// lists exactly that.
import { useRef } from "react";
import { MenuButton, type MenuItem } from "../queue/Menu.js";

export interface ToolbarMoreActions { onReset: () => void; onProcess: () => void; processDisabled: boolean; onTour: () => void }

/** `hidden` is the bar's data-fit; `counts` is the text Supervise's hidden counts hold. */
export function toolbarMoreItems(hidden: readonly string[], counts: string, actions: ToolbarMoreActions): MenuItem[] {
  return [
    ...(hidden.includes("counts") && counts !== "" ? [{ kind: "note", label: counts } as const] : []),
    ...(hidden.includes("process") ? [{ label: "Process", hint: "Experimental", disabled: actions.processDisabled, onSelect: actions.onProcess }] : []),
    ...(hidden.includes("reset") ? [{ label: "Reset layout", onSelect: actions.onReset }] : []),
    ...(hidden.includes("help") ? [{ label: "Replay the walkthrough", onSelect: actions.onTour }] : []),
  ];
}

export function ToolbarMore(props: ToolbarMoreActions) {
  const slot = useRef<HTMLSpanElement | null>(null);
  const items = () => {
    const bar = slot.current?.closest<HTMLElement>(".shell-toolbar");
    return toolbarMoreItems((bar?.dataset["fit"] ?? "").split(" "), bar?.querySelector(".sv-counts")?.textContent ?? "", props);
  };
  return (
    <span ref={slot} className="toolbar-more">
      <MenuButton className="chrome icon" label="⋯" ariaLabel="More toolbar actions" title="More: what does not fit in the toolbar" align="end" items={items} />
    </span>
  );
}
