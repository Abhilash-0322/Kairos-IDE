// KAI-352: a click's splash on Dark Water. The rings are not drawn: a small height field runs the
// wave equation, so rings spread, cross, and fade as on real water. A click pushes the surface
// down, the center rebounds, and thrown drops land around it and start rings of their own. The
// surface is lit by its slope, bright toward the light and dark away from it.
export const SPLASH_SIZE = 200;
export const SPLASH_SECONDS = 1.3;
const CELL = 2;
const N = SPLASH_SIZE / CELL;
const STEPS_PER_SECOND = 150;

type Push = { at: number; x: number; y: number; radius: number; force: number };
export type SplashDrop = { x: number; y: number; launch: number; land: number; size: number; height: number };

export class SplashSim {
  readonly size = N;
  readonly drops: SplashDrop[] = [];
  time = 0;
  #now = new Float32Array(N * N);
  #before = new Float32Array(N * N);
  #next = new Float32Array(N * N);
  #pushes: Push[];
  constructor(random: () => number = Math.random) {
    const c = N / 2;
    this.#pushes = [
      { at: 0, x: c, y: c, radius: 2.5, force: -1.25 },
      // An uneven rim: no real splash is a perfect circle.
      ...Array.from({ length: 3 }, (): Push => { const a = random() * Math.PI * 2; return { at: 0.02, x: c + Math.cos(a) * 3, y: c + Math.sin(a) * 3, radius: 1.5, force: 0.08 + random() * 0.14 }; }),
      { at: 0.14, x: c, y: c, radius: 1.9, force: 0.75 },
      { at: 0.29, x: c, y: c, radius: 1.7, force: -0.4 },
    ];
    const count = 2 + Math.floor(random() * 3); // A pebble throws only a few drops.
    for (let i = 0; i < count; i += 1) {
      const a = (i / count) * Math.PI * 2 + random() * 0.9, reach = 8 + random() * 14, size = 0.35 + random() * 0.45;
      const land = 0.2 + reach * 0.007 + random() * 0.12, x = c + Math.cos(a) * reach, y = c + Math.sin(a) * reach;
      this.drops.push({ x, y, launch: 0.03, land, size, height: 4 + random() * 6 });
      this.#pushes.push({ at: land, x, y, radius: 1 + size * 0.4, force: -0.14 - size * 0.25 });
    }
  }
  get done(): boolean { return this.time >= SPLASH_SECONDS - 1e-3; } // Steps add up with rounding.
  /** The largest height on the surface, for tests. */
  peak(): number { let max = 0; for (const v of this.#now) max = Math.max(max, Math.abs(v)); return max; }

  advance(seconds: number): void {
    const end = Math.min(SPLASH_SECONDS, this.time + seconds);
    while (this.time < end - 1e-6) this.#step();
  }
  #step(): void {
    const dt = 1 / STEPS_PER_SECOND;
    this.time += dt;
    this.#pushes = this.#pushes.filter((p) => { if (p.at > this.time) return true; this.#push(p); return false; });
    const now = this.#now, before = this.#before, next = this.#next;
    for (let y = 1; y < N - 1; y += 1) {
      for (let x = 1; x < N - 1; x += 1) {
        const i = y * N + x, h = now[i]!;
        const near = (now[i - 1]! + now[i + 1]! + now[i - N]! + now[i + N]!) * 0.2
          + (now[i - N - 1]! + now[i - N + 1]! + now[i + N - 1]! + now[i + N + 1]!) * 0.05 - h;
        next[i] = h + (h - before[i]!) * 0.982 + near * 0.42;
      }
    }
    this.#before = now; this.#now = next; this.#next = before;
  }
  #push(p: Push): void {
    const reach = Math.ceil(p.radius * 2.6);
    for (let y = Math.max(1, Math.floor(p.y) - reach); y <= Math.min(N - 2, p.y + reach); y += 1) {
      for (let x = Math.max(1, Math.floor(p.x) - reach); x <= Math.min(N - 2, p.x + reach); x += 1) {
        const add = p.force * Math.exp(-((x - p.x) ** 2 + (y - p.y) ** 2) / (p.radius * p.radius));
        const i = y * N + x;
        this.#now[i] = this.#now[i]! + add; this.#before[i] = this.#before[i]! + add * 0.6;
      }
    }
  }
  /** Fills RGBA pixels (size x size): `light` where the surface faces the light, soft shadow where it turns away. */
  shade(out: Uint8ClampedArray, light: readonly [number, number, number], lightMode = false): void {
    const now = this.#now, c = N / 2;
    const fade = Math.min(1, Math.max(0, (SPLASH_SECONDS - this.time) / 0.6));
    const shadowRgb: readonly [number, number, number] = lightMode ? [92, 78, 60] : [0, 0, 0];
    const shadowGain = lightMode ? 0.24 : 0.6;
    for (let y = 1; y < N - 1; y += 1) {
      for (let x = 1; x < N - 1; x += 1) {
        const i = y * N + x, o = i * 4;
        const slope = (now[i - 1]! - now[i + 1]!) * 0.55 + (now[i - N]! - now[i + N]!) * 0.84;
        const edge = Math.max(0, 1 - Math.hypot(x - c, y - c) / (c - 2)), rim = Math.min(1, edge * 3.2) * fade;
        // A soft sheen that never clips, plus a tight glint on the steepest faces.
        const lit = slope > 0
          ? 0.56 * (1 - Math.exp(-slope * 6)) + 0.4 * (1 - Math.exp(-((slope * 2.4) ** 3)))
          : shadowGain * (1 - Math.exp(slope * 4));
        const on = slope > 0;
        out[o] = on ? light[0] : shadowRgb[0]; out[o + 1] = on ? light[1] : shadowRgb[1]; out[o + 2] = on ? light[2] : shadowRgb[2];
        out[o + 3] = lit * rim * 255;
      }
    }
  }
}

/** Plays one splash at a point of the window, inside `host`; resolves the canvas away when it settles. */
export function playSplash(host: HTMLElement, x: number, y: number, light: readonly [number, number, number], lightMode = false): void {
  const scale = Math.min(2, globalThis.devicePixelRatio || 1);
  const canvas = document.createElement("canvas");
  canvas.className = "kw-splash";
  canvas.width = canvas.height = SPLASH_SIZE * scale;
  canvas.style.width = canvas.style.height = `${SPLASH_SIZE}px`;
  canvas.style.left = `${x - SPLASH_SIZE / 2}px`;
  canvas.style.top = `${y - SPLASH_SIZE / 2}px`;
  const field = document.createElement("canvas");
  field.width = field.height = N;
  const paint = canvas.getContext("2d"), small = field.getContext("2d");
  if (paint === null || small === null) return;
  host.append(canvas);
  const sim = new SplashSim(), pixels = small.createImageData(N, N);
  const color = light.join(", ");
  let last = performance.now();
  const frame = (t: number) => {
    sim.advance(Math.min(0.05, Math.max(0, (t - last) / 1000)));
    last = t;
    if (sim.done || !canvas.isConnected) { canvas.remove(); return; }
    sim.shade(pixels.data, light, lightMode);
    small.putImageData(pixels, 0, 0);
    paint.setTransform(1, 0, 0, 1, 0, 0);
    paint.clearRect(0, 0, canvas.width, canvas.height);
    paint.imageSmoothingQuality = "high";
    paint.drawImage(field, 0, 0, canvas.width, canvas.height);
    paint.setTransform(scale * CELL, 0, 0, scale * CELL, 0, 0);
    for (const d of sim.drops) {
      const p = (sim.time - d.launch) / (d.land - d.launch);
      if (p <= 0 || p >= 1) continue;
      const lift = 4 * p * (1 - p) * d.height, c = N / 2;
      const px = c + (d.x - c) * p, py = c + (d.y - c) * p, r = d.size * (0.7 + lift * 0.05);
      paint.fillStyle = `rgba(0, 0, 0, ${0.35 * (1 - lift / 20)})`;
      paint.beginPath(); paint.ellipse(px, py, r, r * 0.7, 0, 0, Math.PI * 2); paint.fill();
      paint.fillStyle = `rgba(${color}, 0.5)`;
      paint.beginPath(); paint.arc(px, py - lift, r, 0, Math.PI * 2); paint.fill();
      paint.fillStyle = "rgba(255, 255, 255, 0.95)";
      paint.beginPath(); paint.arc(px - r * 0.3, py - lift - r * 0.35, r * 0.38, 0, Math.PI * 2); paint.fill();
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}
