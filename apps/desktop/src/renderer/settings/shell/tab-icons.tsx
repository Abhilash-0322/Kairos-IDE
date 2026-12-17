// KAI-127 lane 1: the Settings tab bar's icons, drawn after Focus Queue's SF Symbols
// (QueueSettingsTab.symbolName) in queue/icons.tsx's house style: 16-unit inline SVGs in
// currentColor, so the tab's accent tint colors them. Filled like the ".fill" symbols.
import type { ReactNode } from "react";
import type { SettingsTabId } from "../model.js";

function Glyph(props: { children: ReactNode }) {
  return <svg className="fq-icon settings-tab-icon" width={16} height={16} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">{props.children}</svg>;
}

/** person.2.fill */
const People = () => (
  <Glyph>
    <circle cx="10.6" cy="5" r="2.3" opacity="0.55" />
    <path d="M6.6 13.4c.4-2.6 2-4 4-4s3.6 1.4 4 4z" opacity="0.55" />
    <circle cx="5.6" cy="5.4" r="2.6" />
    <path d="M.9 14c.4-2.9 2.3-4.4 4.7-4.4s4.3 1.5 4.7 4.4z" />
  </Glyph>
);

/** paintpalette.fill: a palette with four paint wells cut out. */
const Palette = () => (
  <Glyph>
    <path fillRule="evenodd" d="M8 1.5C4.1 1.5 1 4.3 1 7.9c0 3.4 2.8 6.6 6.4 6.6 1.3 0 1.9-.7 1.9-1.5 0-.5-.2-.8-.4-1.1-.2-.3-.4-.6-.4-1 0-.8.6-1.3 1.4-1.3h1.5c2.1 0 3.6-1.5 3.6-3.6C15 3.9 11.9 1.5 8 1.5zM4.6 8.6a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2zm1.6-3.1a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2zm3.6 0a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2zm2.3 2.4a1.1 1.1 0 1 0 0-2.2 1.1 1.1 0 0 0 0 2.2z" />
  </Glyph>
);

/** gearshape.fill: eight teeth around a ring. */
const Gear = () => (
  <Glyph>
    <path fillRule="evenodd" d="M6.9 1h2.2l.4 1.9 1.1.5 1.7-1 1.5 1.5-1 1.7.5 1.1 1.9.4v2.2l-1.9.4-.5 1.1 1 1.7-1.5 1.5-1.7-1-1.1.5-.4 1.9H6.9l-.4-1.9-1.1-.5-1.7 1-1.5-1.5 1-1.7-.5-1.1L.8 9.1V6.9l1.9-.4.5-1.1-1-1.7 1.5-1.5 1.7 1 1.1-.5zM8 10.4a2.4 2.4 0 1 0 0-4.8 2.4 2.4 0 0 0 0 4.8z" />
  </Glyph>
);

/** slider.horizontal.3: three tracks, each with a knob. */
const Sliders = () => (
  <Glyph>
    <rect x="1" y="2.9" width="14" height="1.4" rx="0.7" />
    <rect x="1" y="7.3" width="14" height="1.4" rx="0.7" />
    <rect x="1" y="11.7" width="14" height="1.4" rx="0.7" />
    <circle cx="10.5" cy="3.6" r="2" />
    <circle cx="4.8" cy="8" r="2" />
    <circle cx="8.6" cy="12.4" r="2" />
  </Glyph>
);

/** laptopcomputer.and.iphone: a laptop with a phone in front of it. */
const Devices = () => (
  <Glyph>
    <path fillRule="evenodd" d="M2.5 3h9A1.5 1.5 0 0 1 13 4.5V6h-1.4V4.4H2.4V10H8v1.4H2.5A1.5 1.5 0 0 1 1 9.9V4.5A1.5 1.5 0 0 1 2.5 3z" />
    <rect x="0" y="11.4" width="8" height="1.3" rx="0.6" />
    <path fillRule="evenodd" d="M10.2 7h3.6c.7 0 1.2.5 1.2 1.2v5.6c0 .7-.5 1.2-1.2 1.2h-3.6C9.5 15 9 14.5 9 13.8V8.2C9 7.5 9.5 7 10.2 7zm.1 1.3v5.4h3.4V8.3z" />
  </Glyph>
);

export function SettingsTabIcon(props: { tab: SettingsTabId }) {
  switch (props.tab) {
    case "agents": return <People />;
    case "appearance": return <Palette />;
    case "general": return <Gear />;
    case "devices": return <Devices />;
    case "harness": return <Sliders />;
  }
}
