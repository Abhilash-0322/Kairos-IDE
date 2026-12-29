// KAI-352: the water behind the app while Style is Dark Water (water-prefs.ts, water.css). One
// fixed layer under #root holds a still light pattern, painted once, and the optional fish; a
// second, over everything and deaf to the pointer, holds the splashes. In the lagoon, algae light
// up behind the cursor (water-wake.ts). Nothing else runs between clicks unless fish are on. Reduce Motion stops both; Opaque backgrounds hides the layer.
import { appearancePrefs } from "./appearance-prefs.js";
import {
  FISH_H, FISH_TAIL, FISH_W, SMOOTH_BODY_PATH, SMOOTH_FINS_PATH, SMOOTH_H, SMOOTH_HINGE_X,
  SMOOTH_ORIGIN_X, SMOOTH_ORIGIN_Y, SMOOTH_TAIL_PATH, SMOOTH_W,
  fishPatterns, fishRuns, patternMode, templateCells, type Cells,
} from "./fish-patterns.js";
import { playSplash } from "./water-splash.js";
import { DEFAULT_SAND_COLOR, WATER_THEMES, waterPrefs, waterShadowColor, waterThemeById, type WaterThemeId } from "./water-prefs.js";
import { Wake } from "./water-wake.js";

export const WATER_ATTRIBUTE = "data-water";
const MAX_SPLASHES = 3;

const channels = (hex: string): [number, number, number] =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
const dataUrl = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

const PATTERNS: Readonly<Record<WaterThemeId, { frequency: number; contrast: number; gamma: number; seed: number }>> = {
  hadal: { frequency: 0.007, contrast: 5, gamma: 3, seed: 12 },
  abyss: { frequency: 0.0075, contrast: 5.2, gamma: 3.2, seed: 4 },
  lagoon: { frequency: 0.0095, contrast: 4.4, gamma: 2.7, seed: 8 },
  sand: { frequency: 0.0068, contrast: 4.2, gamma: 2.6, seed: 19 },
};

/** Light (or subtle shadow on Warm Sand) seen through water: folds of turbulence, tiled as a CSP-safe data URL. */
export function waterPattern(id: WaterThemeId, size = 900, sandColor: string = DEFAULT_SAND_COLOR): string {
  const p = PATTERNS[id];
  const color = id === "sand" ? waterShadowColor(sandColor) : (waterThemeById(id) ?? WATER_THEMES[0]!).light;
  const [r, g, b] = channels(color).map((v) => (v / 255).toFixed(3));
  return dataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><filter id="f" x="0" y="0" width="100%" height="100%" color-interpolation-filters="sRGB"><feTurbulence type="turbulence" baseFrequency="${p.frequency}" numOctaves="2" seed="${p.seed}" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 ${r} 0 0 0 0 ${g} 0 0 0 0 ${b} 0 0 0 ${-p.contrast} 1.12"/><feComponentTransfer><feFuncA type="gamma" exponent="${p.gamma}" amplitude="1"/></feComponentTransfer></filter><rect width="100%" height="100%" filter="url(#f)"/></svg>`);
}

/** The lagoon's points of light: the same scatter every time. */
export function waterMotes(size = 700, count = 34): string {
  let seed = 7;
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const dots = Array.from({ length: count }, (_, i) => {
    const x = Math.round(20 + next() * (size - 40)), y = Math.round(20 + next() * (size - 40)), r = 0.6 + next() * 1.1;
    const color = i % 3 === 0 ? "#8dffb8" : "#5ffbe0";
    return `<circle cx="${x}" cy="${y}" r="${(r * 4).toFixed(1)}" fill="${color}" opacity=".08"/><circle cx="${x}" cy="${y}" r="${r.toFixed(2)}" fill="${color}" opacity="${(0.35 + next() * 0.55).toFixed(2)}"/>`;
  }).join("");
  return dataUrl(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${dots}</svg>`);
}

// ---------------------------------------------------------------- fish

const SVG = "http://www.w3.org/2000/svg";
const FISH_SIZES = [1.05, 0.8, 0.9, 0.66, 0.74, 0.58];
const TAIL_HINGE_LOCAL = SMOOTH_HINGE_X - SMOOTH_ORIGIN_X;
const PIXEL_HINGE_LOCAL = FISH_TAIL - FISH_W / 2;
/** Containers with no fill of their own: where water shows, and so where fish head. */
const OPEN_WATER = ".shell, .shell-sidebar, .shell-content, .shell-toolbar, .queue-rail, .fq-list, .sv, .sv-grid, .settings-page, .settings-scroll, .compact-queue, body, html";

type FishSpec =
  | { kind: "classic"; size: number }
  | { kind: "pixel"; cells: Cells }
  | { kind: "smooth"; image: string };
type Fish = { el: SVGSVGElement; tail: SVGElement; pixel: boolean; z: number; x: number; y: number; a: number; tx: number; ty: number; beat: number; rush: number };

let fishClipSeq = 0;

function path(d: string, opacity: string): SVGPathElement {
  const el = document.createElementNS(SVG, "path");
  el.setAttribute("d", d); el.setAttribute("fill", "currentColor"); el.setAttribute("opacity", opacity);
  return el;
}

/** A painted top-down pixel fish: its body and pectoral fins, plus a tail that wags around its hinge. */
function drawPixels(el: SVGSVGElement, cells: Cells): SVGGElement {
  const group = (from: number, to: number) => {
    const g = document.createElementNS(SVG, "g");
    for (const [x, y, w, color] of fishRuns(cells, from, to)) {
      const r = document.createElementNS(SVG, "rect");
      for (const [k, v] of [["x", x - FISH_W / 2], ["y", y - FISH_H / 2], ["width", w], ["height", 1], ["fill", color]] as const) r.setAttribute(k, String(v));
      g.append(r);
    }
    return g;
  };
  const tail = group(0, FISH_TAIL);
  el.setAttribute("shape-rendering", "crispEdges");
  el.append(tail, group(FISH_TAIL, FISH_W));
  return tail;
}

/** A painted smooth top-down fish: PNG clipped to tail and body+fins so the tail wags smoothly. */
function drawSmoothPainted(el: SVGSVGElement, image: string): SVGGElement {
  const seq = (fishClipSeq += 1);
  const tailId = `kw-ft-${seq}`, bodyId = `kw-fb-${seq}`;
  const defs = document.createElementNS(SVG, "defs");
  const makeClip = (id: string, paths: readonly string[]) => {
    const cp = document.createElementNS(SVG, "clipPath");
    cp.setAttribute("id", id);
    for (const d of paths) {
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      p.setAttribute("transform", `translate(${-SMOOTH_ORIGIN_X} ${-SMOOTH_ORIGIN_Y})`);
      cp.append(p);
    }
    return cp;
  };
  defs.append(makeClip(tailId, [SMOOTH_TAIL_PATH]), makeClip(bodyId, [SMOOTH_FINS_PATH, SMOOTH_BODY_PATH]));
  const makeImg = () => {
    const img = document.createElementNS(SVG, "image");
    img.setAttribute("href", image);
    img.setAttribute("x", String(-SMOOTH_ORIGIN_X));
    img.setAttribute("y", String(-SMOOTH_ORIGIN_Y));
    img.setAttribute("width", String(SMOOTH_W));
    img.setAttribute("height", String(SMOOTH_H));
    return img;
  };
  const tail = document.createElementNS(SVG, "g");
  const tailClip = document.createElementNS(SVG, "g");
  tailClip.setAttribute("clip-path", `url(#${tailId})`);
  tailClip.append(makeImg());
  tail.append(tailClip);
  const body = document.createElementNS(SVG, "g");
  body.setAttribute("clip-path", `url(#${bodyId})`);
  body.append(makeImg());
  el.append(defs, tail, body);
  return tail;
}

class Shoal {
  #kind = "";
  #fish: Fish[] = [];
  #frame = 0;
  #last = 0;
  readonly #host: HTMLElement;
  readonly #still: () => boolean;
  constructor(host: HTMLElement, still: () => boolean) { this.#host = host; this.#still = still; }

  set(on: boolean, specs: readonly FishSpec[]): void {
    const kind = on ? JSON.stringify(specs) : "";
    if (kind !== this.#kind) { cancelAnimationFrame(this.#frame); this.#frame = 0; this.#host.replaceChildren(); this.#fish = []; this.#kind = kind; }
    if (!on) return;
    if (this.#fish.length === 0) {
      this.#fish = specs.map((spec, i) => {
        const el = document.createElementNS(SVG, "svg");
        const pixel = spec.kind === "pixel";
        const z = spec.kind === "classic" ? spec.size : pixel ? 1.48 - (i % 3) * 0.18 : 1 - (i % 3) * 0.14;
        el.setAttribute("class", pixel ? "kw-fish kw-pixel" : "kw-fish");
        let tail: SVGElement;
        if (spec.kind === "pixel") tail = drawPixels(el, spec.cells);
        else if (spec.kind === "smooth") tail = drawSmoothPainted(el, spec.image);
        else {
          const tx = `translate(${-SMOOTH_ORIGIN_X} ${-SMOOTH_ORIGIN_Y})`;
          const tPath = path(SMOOTH_TAIL_PATH, ".62"); tPath.setAttribute("transform", tx);
          const fPath = path(SMOOTH_FINS_PATH, ".55"); fPath.setAttribute("transform", tx);
          const bPath = path(SMOOTH_BODY_PATH, "1"); bPath.setAttribute("transform", tx);
          tail = document.createElementNS(SVG, "g");
          tail.append(tPath);
          el.append(tail, fPath, bPath);
        }
        this.#host.append(el);
        const fish: Fish = { el, tail, pixel, z, x: 0, y: 0, a: Math.random() * 6.28, tx: 0, ty: 0, beat: Math.random() * 6, rush: 0 };
        this.#aim(fish); fish.x = fish.tx; fish.y = fish.ty; this.#aim(fish); this.#place(fish);
        return fish;
      });
    }
    if (this.#frame === 0 && !this.#still()) { this.#last = performance.now(); this.#frame = requestAnimationFrame(this.#swim); }
  }
  scare(x: number, y: number): void {
    for (const f of this.#fish) {
      const dx = f.x - x, dy = f.y - y, away = Math.hypot(dx, dy);
      if (away < 300) { f.rush = 1.4; f.tx = f.x + (dx / (away || 1)) * 340; f.ty = f.y + (dy / (away || 1)) * 340; }
    }
  }
  #aim(f: Fish): void {
    for (let i = 0; i < 14; i += 1) {
      f.tx = Math.random() * innerWidth; f.ty = Math.random() * innerHeight;
      if (document.elementFromPoint(f.tx, f.ty)?.matches(OPEN_WATER) === true) return;
    }
  }
  #place(f: Fish): void {
    // Top-down view for both pixel and smooth fish: full 360° swim rotation + side-to-side tail wag.
    f.el.style.transform = `translate(${f.x.toFixed(1)}px, ${f.y.toFixed(1)}px) rotate(${f.a.toFixed(3)}rad) scale(${f.z})`;
    if (f.pixel) {
      const deg = Math.round(Math.sin(f.beat) * 3) * 6;
      f.tail.setAttribute("transform", `rotate(${deg} ${PIXEL_HINGE_LOCAL} 0)`);
      return;
    }
    f.tail.setAttribute("transform", `rotate(${(Math.sin(f.beat) * 20).toFixed(1)} ${TAIL_HINGE_LOCAL} 0)`);
  }
  readonly #swim = (t: number): void => {
    if (this.#still()) { this.#frame = 0; return; }
    this.#frame = requestAnimationFrame(this.#swim);
    if (t - this.#last < 30) return; // About 30 frames a second is enough for a slow fish.
    const dt = Math.min(0.06, (t - this.#last) / 1000);
    this.#last = t;
    for (const f of this.#fish) {
      f.rush = Math.max(0, f.rush - dt);
      const outside = f.x < -60 || f.y < -60 || f.x > innerWidth + 60 || f.y > innerHeight + 60;
      if (outside || Math.hypot(f.tx - f.x, f.ty - f.y) < 34) this.#aim(f);
      const want = Math.atan2(f.ty - f.y, f.tx - f.x) - f.a, turn = Math.atan2(Math.sin(want), Math.cos(want));
      const most = (f.rush > 0 ? 7 : 1.7) * dt;
      f.a += Math.max(-most, Math.min(most, turn));
      const sizeNorm = f.pixel ? f.z / 1.48 : f.z;
      const speed = 30 * (1.3 - sizeNorm * 0.35) * (1 + f.rush * 4) * (Math.abs(turn) > 1 ? 0.6 : 1);
      f.x += Math.cos(f.a) * speed * dt; f.y += Math.sin(f.a) * speed * dt; f.beat += dt * (4 + speed * 0.09);
      this.#place(f);
    }
  };
}

// ---------------------------------------------------------------- the layer

/** Mounts the water whenever Dark Water is on and takes it away when it is not. Returns the stop function. */
export function startWaterLayer(): () => void {
  if (typeof document === "undefined") return () => {};
  const root = document.documentElement;
  const media = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)");
  const still = () => media?.matches === true;
  const layer = document.createElement("div"), light = document.createElement("div"), motes = document.createElement("div"), shoalHost = document.createElement("div"), over = document.createElement("div");
  layer.className = "kw-water"; light.className = "kw-light"; motes.className = "kw-motes"; shoalHost.className = "kw-shoal"; over.className = "kw-over";
  layer.setAttribute("aria-hidden", "true"); over.setAttribute("aria-hidden", "true");
  layer.append(light, motes, shoalHost);
  const shoal = new Shoal(shoalHost, still);
  let painted = "";
  const wake = new Wake(over, [[77, 255, 216], [120, 255, 180], [70, 200, 255]]);

  const sync = () => {
    const p = waterPrefs.current, on = waterPrefs.active && !appearancePrefs.current.opaque;
    if (!on) { shoal.set(false, []); wake.clear(); layer.remove(); over.remove(); root.removeAttribute(WATER_ATTRIBUTE); return; }
    const theme = waterThemeById(p.theme) ?? WATER_THEMES[0]!;
    const paintKey = `${p.theme}:${p.theme === "sand" ? p.sandColor : ""}`;
    if (painted !== paintKey) {
      painted = paintKey;
      layer.dataset["theme"] = p.theme;
      layer.dataset["polarity"] = theme.polarity;
      light.style.backgroundImage = waterPattern(p.theme, 900, p.sandColor);
      light.style.setProperty("--kw-pattern", String(theme.pattern));
      motes.style.backgroundImage = p.theme === "lagoon" ? waterMotes() : "none";
    }
    layer.dataset["motion"] = p.motion;
    shoalHost.style.color = p.fishColor;
    if (!layer.isConnected) { document.body.prepend(layer); document.body.append(over); }
    root.setAttribute(WATER_ATTRIBUTE, "on");
    if (p.theme !== "lagoon" || !p.wake || still()) wake.clear();
    const saved = fishPatterns.current;
    const specs: FishSpec[] = p.pixelFish
      ? (saved.filter((f) => patternMode(f) === "pixel").length > 0
        ? saved.filter((f) => patternMode(f) === "pixel").map((f) => ({ kind: "pixel" as const, cells: f.cells }))
        : Array.from({ length: 4 }, () => ({ kind: "pixel" as const, cells: templateCells(p.fishColor) })))
      : (saved.filter((f) => patternMode(f) === "smooth" && f.image !== undefined).length > 0
        ? saved.filter((f) => patternMode(f) === "smooth" && f.image !== undefined).map((f) => ({ kind: "smooth" as const, image: f.image! }))
        : FISH_SIZES.map((size) => ({ kind: "classic" as const, size })));
    shoal.set(p.fish, specs);
  };
  const splash = (event: PointerEvent) => {
    const p = waterPrefs.current;
    if (!over.isConnected || !p.splash || event.button !== 0 || still()) return;
    if (!p.splashOverPanes) {
      const target = event.target;
      if (!(target instanceof Element) || !target.matches(OPEN_WATER)) return;
    }
    const host = p.splashOverPanes ? over : layer;
    if (host.querySelectorAll(".kw-splash").length >= MAX_SPLASHES) return;
    const theme = waterThemeById(p.theme) ?? WATER_THEMES[0]!;
    playSplash(host, event.clientX, event.clientY, channels(theme.splash), theme.polarity === "light");
    shoal.scare(event.clientX, event.clientY);
  };
  const stir = (event: PointerEvent) => {
    const p = waterPrefs.current;
    if (!over.isConnected || p.theme !== "lagoon" || !p.wake || event.pointerType === "touch" || still()) return;
    wake.move(event.clientX, event.clientY, 1 - (p.depth / 100) * 0.8);
  };
  document.addEventListener("pointermove", stir, { capture: true, passive: true });
  // Capture: panes that stop the event still splash.
  document.addEventListener("pointerdown", splash, { capture: true, passive: true });
  media?.addEventListener("change", sync);
  const stops = [waterPrefs.subscribe(sync), appearancePrefs.subscribe(sync), fishPatterns.subscribe(sync)];
  sync();
  return () => {
    for (const stop of stops) stop();
    document.removeEventListener("pointerdown", splash, { capture: true });
    document.removeEventListener("pointermove", stir, { capture: true });
    wake.clear();
    media?.removeEventListener("change", sync);
    shoal.set(false, []); layer.remove(); over.remove(); root.removeAttribute(WATER_ATTRIBUTE);
  };
}
