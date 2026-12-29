// KAI-352: paint a pixel fish. Opens under Dark Water › Fish › Pixel fish. It starts from a template;
// every saved pattern is one fish in the water, under the name it was given.
import { useEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import { FISH_H, FISH_W, MAX_PATTERNS, NAME_MAX, fishName, fishPatterns, fishRuns, templateCells, type Cells, type FishPattern } from "../../theme/fish-patterns.js";
import { FISH_COLORS } from "../../theme/water-prefs.js";
import { SettingCaption } from "../primitives.js";

const PAINTS = [...FISH_COLORS, { label: "White", color: "#ffffff" }, { label: "Black", color: "#101214" }];

export function PixelFish(props: { cells: Cells; label?: string }) {
  return (
    <svg className="fish-pixels" viewBox={`0 0 ${FISH_W} ${FISH_H}`} shapeRendering="crispEdges" role={props.label === undefined ? undefined : "img"}
      aria-label={props.label} aria-hidden={props.label === undefined ? true : undefined}>
      {fishRuns(props.cells).map(([x, y, w, color]) => <rect key={`${x}-${y}`} x={x} y={y} width={w} height={1} fill={color} />)}
    </svg>
  );
}

export function FishStudio(props: { color: string }) {
  const read = () => fishPatterns.current;
  const saved = useSyncExternalStore((listener) => fishPatterns.subscribe(listener), read, read);
  const [cells, setCells] = useState<Cells>(() => templateCells(props.color));
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  /** null erases. */
  const [paint, setPaint] = useState<string | null>("#efb63a");
  const [cursor, setCursor] = useState({ x: 8, y: 5 });
  const [focused, setFocused] = useState(false);
  const painting = useRef(false);
  useEffect(() => { fishPatterns.refresh(); }, []);
  const full = editing === null && saved.length >= MAX_PATTERNS, empty = cells.every((c) => c === null);

  const dab = (x: number, y: number, color = paint) => {
    if (x < 0 || y < 0 || x >= FISH_W || y >= FISH_H) return;
    setCells((now) => (now[y * FISH_W + x] === color ? now : now.map((c, i) => (i === y * FISH_W + x ? color : c))));
  };
  const at = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    dab(Math.floor(((e.clientX - box.left) / box.width) * FISH_W), Math.floor(((e.clientY - box.top) / box.height) * FISH_H));
  };
  const key = (e: KeyboardEvent) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (step !== undefined) setCursor((c) => ({ x: Math.min(FISH_W - 1, Math.max(0, c.x + step[0]!)), y: Math.min(FISH_H - 1, Math.max(0, c.y + step[1]!)) }));
    else if (e.key === " " || e.key === "Enter") dab(cursor.x, cursor.y);
    else if (e.key === "Backspace" || e.key === "Delete") dab(cursor.x, cursor.y, null);
    else return;
    e.preventDefault();
  };
  const start = (pattern: FishPattern | null) => {
    setEditing(pattern?.id ?? null); setName(pattern?.name ?? ""); setCells(pattern?.cells ?? templateCells(props.color));
  };
  const save = () => {
    const id = editing ?? crypto.randomUUID();
    if (fishPatterns.save({ id, name: fishName(name === "" ? `Fish ${saved.length + 1}` : name), cells })) start(null);
  };

  return (
    <div className="fish-studio">
      {saved.length > 0 ? (
        <ul className="fish-saved" aria-label="Your fish">
          {saved.map((p) => (
            <li key={p.id} className={p.id === editing ? "on" : ""}>
              <PixelFish cells={p.cells} label={`${p.name}, painted fish`} />
              <span title={p.name}>{p.name}</span>
              <button type="button" className="appearance-link" aria-label={`Edit ${p.name}`} onClick={() => start(p)}>Edit</button>
              <button type="button" className="appearance-link" aria-label={`Remove ${p.name}`}
                onClick={() => { fishPatterns.remove(p.id); if (editing === p.id) start(null); }}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="fish-editor">
        <svg className="fish-canvas" viewBox={`0 0 ${FISH_W} ${FISH_H}`} shapeRendering="crispEdges" tabIndex={0} role="application"
          aria-label="Fish pattern. Arrow keys move, Space paints, Delete erases."
          onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={key}
          onPointerDown={(e) => { if (e.button !== 0) return; painting.current = true; e.currentTarget.setPointerCapture(e.pointerId); at(e); }}
          onPointerMove={(e) => { if (painting.current) at(e); }}
          onPointerUp={() => { painting.current = false; }} onPointerCancel={() => { painting.current = false; }}>
          {cells.map((c, i) => (
            <rect key={i} x={(i % FISH_W) + 0.04} y={Math.floor(i / FISH_W) + 0.04} width={0.92} height={0.92} fill={c ?? "var(--fq-surface-2)"} />
          ))}
          {focused ? <rect x={cursor.x + 0.06} y={cursor.y + 0.06} width={0.88} height={0.88} fill="none" stroke="var(--fq-text)" strokeWidth={0.12} /> : null}
        </svg>
        <div className="water-fish" role="radiogroup" aria-label="Paint">
          {PAINTS.map((p) => (
            <button key={p.color} type="button" role="radio" aria-checked={paint === p.color} aria-label={p.label} title={p.label}
              className={`hl-swatch${paint === p.color ? " on" : ""}`} style={{ background: p.color }} onClick={() => setPaint(p.color)} />
          ))}
          <label className={`hl-swatch hl-custom${paint !== null && !PAINTS.some((p) => p.color === paint) ? " on" : " unset"}`} title="Any color">
            <input type="color" aria-label="Custom paint" value={paint ?? "#efb63a"} onChange={(e) => setPaint(e.target.value)} />
          </label>
          <button type="button" className={`glow-chip${paint === null ? " on" : ""}`} aria-pressed={paint === null} onClick={() => setPaint(null)}>Eraser</button>
          <button type="button" className="glow-chip" onClick={() => setCells(templateCells(props.color))}>Template</button>
        </div>
        <div className="fish-name">
          <input type="text" aria-label="Fish name" placeholder="Name this fish" maxLength={NAME_MAX} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && !full && !empty) save(); }} />
          <button type="button" className="glow-chip" disabled={full || empty} onClick={save}>{editing === null ? "Save fish" : "Save changes"}</button>
          {editing !== null ? <button type="button" className="appearance-link" onClick={() => start(null)}>Cancel</button> : null}
        </div>
        <SettingCaption>
          {full ? `The water holds ${MAX_PATTERNS} fish. Remove one to add another.`
            : saved.length === 0 ? "Until you save one, a few template fish swim in the color above." : "Each saved pattern is one fish."}
        </SettingCaption>
      </div>
    </div>
  );
}
