// KAI-352: unified fish canvas for Dark Water › Fish. Works for both higher-def top-down pixel fish
// (36x23 grid) and smooth painted top-down fish (anti-aliased canvas clipped to the classic koi
// silhouette). Supports brush sizes, colors, eraser, mirror symmetry, template, and clear.
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import {
  FISH_H, FISH_W, MAX_PATTERNS, NAME_MAX, SMOOTH_BODY_PATH, SMOOTH_FINS_PATH, SMOOTH_H,
  SMOOTH_TAIL_PATH, SMOOTH_W, drawSmoothTemplate, fishName, fishPatterns, fishRuns,
  patternMode, templateCells, type Cells, type FishMode, type FishPattern,
} from "../../theme/fish-patterns.js";
import { FISH_COLORS } from "../../theme/water-prefs.js";
import { SettingCaption } from "../primitives.js";

const PAINTS = [...FISH_COLORS, { label: "White", color: "#ffffff" }, { label: "Black", color: "#101214" }];
const BRUSH_SIZES = [
  { id: 1, label: "1", title: "Fine brush", pixel: 1, smooth: 1.4 },
  { id: 2, label: "2", title: "Small brush", pixel: 2, smooth: 2.8 },
  { id: 3, label: "3", title: "Medium brush", pixel: 3, smooth: 5.2 },
  { id: 4, label: "4", title: "Wide brush", pixel: 4, smooth: 8.5 },
] as const;

const CANVAS_SCALE = 4;
const CANVAS_W = SMOOTH_W * CANVAS_SCALE;
const CANVAS_H = SMOOTH_H * CANVAS_SCALE;

export function PixelFish(props: { cells: Cells; label?: string }) {
  return (
    <svg className="fish-pixels" viewBox={`0 0 ${FISH_W} ${FISH_H}`} shapeRendering="crispEdges" role={props.label === undefined ? undefined : "img"}
      aria-label={props.label} aria-hidden={props.label === undefined ? true : undefined}>
      {fishRuns(props.cells).map(([x, y, w, color]) => <rect key={`${x}-${y}`} x={x} y={y} width={w} height={1} fill={color} />)}
    </svg>
  );
}

export function SmoothFishThumb(props: { image: string; label?: string }) {
  const id = useId();
  return (
    <svg className="fish-pixels fish-smooth-thumb" viewBox={`0 0 ${SMOOTH_W} ${SMOOTH_H}`} role={props.label === undefined ? undefined : "img"}
      aria-label={props.label} aria-hidden={props.label === undefined ? true : undefined}>
      <defs>
        <clipPath id={id}>
          <path d={SMOOTH_TAIL_PATH} />
          <path d={SMOOTH_FINS_PATH} />
          <path d={SMOOTH_BODY_PATH} />
        </clipPath>
      </defs>
      <image href={props.image} x={0} y={0} width={SMOOTH_W} height={SMOOTH_H} clipPath={`url(#${id})`} />
    </svg>
  );
}

function applyFishClip(ctx: CanvasRenderingContext2D): void {
  ctx.beginPath();
  const clip = new Path2D();
  clip.addPath(new Path2D(SMOOTH_TAIL_PATH));
  clip.addPath(new Path2D(SMOOTH_FINS_PATH));
  clip.addPath(new Path2D(SMOOTH_BODY_PATH));
  ctx.clip(clip);
}

function canvasHasInk(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext("2d");
  if (ctx === null) return false;
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) return true;
  return false;
}

export function FishStudio(props: { color: string; mode?: FishMode }) {
  const propMode: FishMode = props.mode ?? "pixel";
  const read = () => fishPatterns.current;
  const saved = useSyncExternalStore((listener) => fishPatterns.subscribe(listener), read, read);
  const [editing, setEditing] = useState<string | null>(null);
  const [editMode, setEditMode] = useState<FishMode | null>(null);
  const mode: FishMode = editMode ?? propMode;

  const [cells, setCells] = useState<Cells>(() => templateCells(props.color));
  const [smoothHasInk, setSmoothHasInk] = useState(true);
  const [name, setName] = useState("");
  /** null erases. */
  const [paint, setPaint] = useState<string | null>("#efb63a");
  const [brushId, setBrushId] = useState<number>(1);
  const [mirror, setMirror] = useState(true);
  const [cursor, setCursor] = useState({ x: Math.floor(FISH_W / 2), y: Math.floor(FISH_H / 2) });
  const [focused, setFocused] = useState(false);

  const painting = useRef(false);
  const lastPt = useRef<{ x: number; y: number } | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pendingImageRef = useRef<string | "template" | "clear" | null>("template");
  const colorRef = useRef(props.color);
  useEffect(() => { colorRef.current = props.color; }, [props.color]);

  const brush = BRUSH_SIZES.find((b) => b.id === brushId) ?? BRUSH_SIZES[0]!;

  useEffect(() => { fishPatterns.refresh(); }, []);

  // Populate smooth canvas whenever entering smooth mode or loading a smooth fish/template.
  const loadSmoothCanvas = useCallback((kind: string | "template" | "clear", templateColor = colorRef.current) => {
    const canvas = canvasRef.current;
    if (canvas === null) { pendingImageRef.current = kind; return; }
    const ctx = canvas.getContext("2d");
    if (ctx === null) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    if (kind === "clear") {
      setSmoothHasInk(false);
      pendingImageRef.current = null;
      return;
    }
    if (kind === "template") {
      ctx.save();
      ctx.scale(CANVAS_SCALE, CANVAS_SCALE);
      applyFishClip(ctx);
      drawSmoothTemplate(ctx, templateColor);
      ctx.restore();
      setSmoothHasInk(true);
      pendingImageRef.current = null;
      return;
    }
    const img = new Image();
    img.onload = () => {
      const c = canvasRef.current;
      const g = c?.getContext("2d");
      if (c === null || g === null || g === undefined) return;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      setSmoothHasInk(canvasHasInk(c));
    };
    img.src = kind;
    pendingImageRef.current = null;
  }, []);

  useEffect(() => {
    if (mode !== "smooth") return;
    loadSmoothCanvas(pendingImageRef.current ?? "template");
  }, [mode, loadSmoothCanvas]);

  const full = editing === null && saved.length >= MAX_PATTERNS;
  const empty = mode === "pixel" ? cells.every((c) => c === null) : !smoothHasInk;

  // -------------------------------- Pixel drawing
  const dabPixel = (cx: number, cy: number, color = paint) => {
    const size = brush.pixel;
    const startOff = Math.floor((size - 1) / 2);
    setCells((now) => {
      let next: (string | null)[] | null = null;
      const setAt = (px: number, py: number) => {
        if (px < 0 || py < 0 || px >= FISH_W || py >= FISH_H) return;
        const idx = py * FISH_W + px;
        if ((next ?? now)[idx] === color) return;
        if (next === null) next = [...now];
        next[idx] = color;
      };
      for (let dy = 0; dy < size; dy += 1) {
        for (let dx = 0; dx < size; dx += 1) {
          const px = cx - startOff + dx;
          const py = cy - startOff + dy;
          setAt(px, py);
          if (mirror) setAt(px, FISH_H - 1 - py);
        }
      }
      return next ?? now;
    });
  };
  const atPixel = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    dabPixel(Math.floor(((e.clientX - box.left) / box.width) * FISH_W), Math.floor(((e.clientY - box.top) / box.height) * FISH_H));
  };
  const keyPixel = (e: KeyboardEvent) => {
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (step !== undefined) setCursor((c) => ({ x: Math.min(FISH_W - 1, Math.max(0, c.x + step[0]!)), y: Math.min(FISH_H - 1, Math.max(0, c.y + step[1]!)) }));
    else if (e.key === " " || e.key === "Enter") dabPixel(cursor.x, cursor.y);
    else if (e.key === "Backspace" || e.key === "Delete") dabPixel(cursor.x, cursor.y, null);
    else return;
    e.preventDefault();
  };

  // -------------------------------- Smooth drawing
  const smoothCoords = (e: PointerEvent<HTMLCanvasElement>): { x: number; y: number } => {
    const box = e.currentTarget.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * SMOOTH_W,
      y: ((e.clientY - box.top) / box.height) * SMOOTH_H,
    };
  };
  const strokeSmooth = (from: { x: number; y: number }, to: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (canvas === null || ctx === null || ctx === undefined) return;
    const drawSegment = (x0: number, y0: number, x1: number, y1: number) => {
      ctx.save();
      ctx.scale(CANVAS_SCALE, CANVAS_SCALE);
      applyFishClip(ctx);
      ctx.globalCompositeOperation = paint === null ? "destination-out" : "source-over";
      ctx.strokeStyle = paint ?? "#000000";
      ctx.fillStyle = paint ?? "#000000";
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.lineWidth = brush.smooth;
      if (Math.hypot(x1 - x0, y1 - y0) < 0.05) {
        ctx.beginPath();
        ctx.arc(x0, y0, brush.smooth / 2, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.lineTo(x1, y1);
        ctx.stroke();
      }
      ctx.restore();
    };
    drawSegment(from.x, from.y, to.x, to.y);
    if (mirror) drawSegment(from.x, SMOOTH_H - from.y, to.x, SMOOTH_H - to.y);
    if (paint !== null) setSmoothHasInk(true);
  };

  // -------------------------------- Actions
  const start = (pattern: FishPattern | null) => {
    if (pattern === null) {
      setEditing(null);
      setEditMode(null);
      setName("");
      if (propMode === "pixel") setCells(templateCells(props.color));
      else loadSmoothCanvas("template");
      return;
    }
    const m = patternMode(pattern);
    setEditing(pattern.id);
    setEditMode(m);
    setName(pattern.name);
    if (m === "pixel") {
      setCells(pattern.cells);
    } else {
      pendingImageRef.current = pattern.image ?? "template";
      if (mode === "smooth") loadSmoothCanvas(pendingImageRef.current);
    }
  };
  const resetTemplate = () => {
    if (mode === "pixel") setCells(templateCells(props.color));
    else loadSmoothCanvas("template");
  };
  const clearCanvas = () => {
    if (mode === "pixel") setCells(Array(FISH_W * FISH_H).fill(null));
    else loadSmoothCanvas("clear");
  };
  const save = () => {
    const id = editing ?? crypto.randomUUID();
    const label = fishName(name === "" ? `Fish ${saved.length + 1}` : name);
    if (mode === "smooth") {
      const canvas = canvasRef.current;
      if (canvas === null || !canvasHasInk(canvas)) { setSmoothHasInk(false); return; }
      const image = canvas.toDataURL("image/png");
      if (fishPatterns.save({ id, name: label, mode: "smooth", cells: [], image })) start(null);
      return;
    }
    if (fishPatterns.save({ id, name: label, mode: "pixel", cells })) start(null);
  };

  const hasBothKinds = saved.some((p) => patternMode(p) === "pixel") && saved.some((p) => patternMode(p) === "smooth");

  return (
    <div className="fish-studio">
      {saved.length > 0 ? (
        <ul className="fish-saved" aria-label="Your fish">
          {saved.map((p) => {
            const pMode = patternMode(p);
            return (
              <li key={p.id} className={p.id === editing ? "on" : ""}>
                {pMode === "smooth" && p.image !== undefined
                  ? <SmoothFishThumb image={p.image} label={`${p.name}, painted smooth fish`} />
                  : <PixelFish cells={p.cells} label={`${p.name}, painted pixel fish`} />}
                <span title={p.name}>
                  {p.name}
                  {hasBothKinds ? <small className="fish-kind">{pMode === "smooth" ? " smooth" : " pixel"}</small> : null}
                </span>
                <button type="button" className="appearance-link" aria-label={`Edit ${p.name}`} onClick={() => start(p)}>Edit</button>
                <button type="button" className="appearance-link" aria-label={`Remove ${p.name}`}
                  onClick={() => { fishPatterns.remove(p.id); if (editing === p.id) start(null); }}>Remove</button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="fish-editor">
        {mode === "pixel" ? (
          <svg className="fish-canvas" viewBox={`0 0 ${FISH_W} ${FISH_H}`} shapeRendering="crispEdges" tabIndex={0} role="application"
            aria-label="Top-down pixel fish canvas. Arrow keys move, Space paints, Delete erases."
            onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} onKeyDown={keyPixel}
            onPointerDown={(e) => { if (e.button !== 0) return; painting.current = true; e.currentTarget.setPointerCapture(e.pointerId); atPixel(e); }}
            onPointerMove={(e) => { if (painting.current) atPixel(e); }}
            onPointerUp={() => { painting.current = false; }} onPointerCancel={() => { painting.current = false; }}>
            {cells.map((c, i) => (
              <rect key={i} x={(i % FISH_W) + 0.03} y={Math.floor(i / FISH_W) + 0.03} width={0.94} height={0.94} fill={c ?? "var(--fq-surface-2)"} />
            ))}
            {mirror ? <line x1={0} y1={FISH_H / 2} x2={FISH_W} y2={FISH_H / 2} stroke="var(--fq-text-faint)" strokeWidth={0.1} strokeDasharray="0.5 0.5" opacity={0.5} pointerEvents="none" /> : null}
            {focused ? <rect x={cursor.x + 0.06} y={cursor.y + 0.06} width={0.88} height={0.88} fill="none" stroke="var(--fq-text)" strokeWidth={0.18} /> : null}
          </svg>
        ) : (
          <div className="fish-canvas-wrap">
            <svg className="fish-guide" viewBox={`0 0 ${SMOOTH_W} ${SMOOTH_H}`} aria-hidden="true">
              <path d={SMOOTH_TAIL_PATH} />
              <path d={SMOOTH_FINS_PATH} />
              <path d={SMOOTH_BODY_PATH} />
              {mirror ? <line x1={0} y1={SMOOTH_H / 2} x2={SMOOTH_W} y2={SMOOTH_H / 2} strokeDasharray="1.4 1.4" /> : null}
            </svg>
            <canvas ref={canvasRef} className="fish-canvas-smooth" width={CANVAS_W} height={CANVAS_H}
              aria-label="Top-down smooth fish canvas. Drag to paint inside the fish silhouette."
              onPointerDown={(e) => {
                if (e.button !== 0) return;
                painting.current = true;
                e.currentTarget.setPointerCapture(e.pointerId);
                const pt = smoothCoords(e);
                lastPt.current = pt;
                strokeSmooth(pt, pt);
              }}
              onPointerMove={(e) => {
                if (!painting.current || lastPt.current === null) return;
                const pt = smoothCoords(e);
                strokeSmooth(lastPt.current, pt);
                lastPt.current = pt;
              }}
              onPointerUp={() => {
                painting.current = false;
                lastPt.current = null;
                if (paint === null && canvasRef.current !== null) setSmoothHasInk(canvasHasInk(canvasRef.current));
              }}
              onPointerCancel={() => {
                painting.current = false;
                lastPt.current = null;
              }} />
          </div>
        )}
        <div className="water-fish" role="radiogroup" aria-label="Paint">
          {PAINTS.map((p) => (
            <button key={p.color} type="button" role="radio" aria-checked={paint === p.color} aria-label={p.label} title={p.label}
              className={`hl-swatch${paint === p.color ? " on" : ""}`} style={{ background: p.color }} onClick={() => setPaint(p.color)} />
          ))}
          <label className={`hl-swatch hl-custom${paint !== null && !PAINTS.some((p) => p.color === paint) ? " on" : " unset"}`} title="Any color">
            <input type="color" aria-label="Custom paint" value={paint ?? "#efb63a"} onChange={(e) => setPaint(e.target.value)} />
          </label>
          <button type="button" className={`glow-chip${paint === null ? " on" : ""}`} aria-pressed={paint === null} onClick={() => setPaint(null)}>Eraser</button>
        </div>
        <div className="fish-tools">
          <div className="fish-brushes" role="radiogroup" aria-label="Brush size">
            <span className="fish-tool-label">Brush</span>
            {BRUSH_SIZES.map((b) => (
              <button key={b.id} type="button" role="radio" aria-checked={brushId === b.id} title={b.title} aria-label={b.title}
                className={`glow-chip fish-brush-chip${brushId === b.id ? " on" : ""}`} onClick={() => setBrushId(b.id)}>
                <i className={mode === "pixel" ? "sq" : "dot"} style={{ width: `${3 + b.id * 2.5}px`, height: `${3 + b.id * 2.5}px` }} />
              </button>
            ))}
          </div>
          <button type="button" className={`glow-chip${mirror ? " on" : ""}`} aria-pressed={mirror}
            title="Mirror strokes across the center spine" onClick={() => setMirror((m) => !m)}>Mirror</button>
          <button type="button" className="glow-chip" onClick={resetTemplate}>Template</button>
          <button type="button" className="glow-chip" onClick={clearCanvas}>Clear</button>
        </div>
        <div className="fish-name">
          <input type="text" aria-label="Fish name" placeholder="Name this fish" maxLength={NAME_MAX} value={name} onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && !full && !empty) save(); }} />
          <button type="button" className="glow-chip" disabled={full || empty} onClick={save}>{editing === null ? "Save fish" : "Save changes"}</button>
          {editing !== null ? <button type="button" className="appearance-link" onClick={() => start(null)}>Cancel</button> : null}
        </div>
        <SettingCaption>
          {full ? `The water holds ${MAX_PATTERNS} fish. Remove one to add another.`
            : mode === "pixel"
              ? "Top-down pixel canvas (36 × 23). Each saved pixel fish swims in the water; if none are saved, template fish swim in the color above."
              : "Top-down smooth canvas. Paint stripes or koi spots inside the silhouette; if none are saved, classic smooth fish swim in the color above."}
        </SettingCaption>
      </div>
    </div>
  );
}
