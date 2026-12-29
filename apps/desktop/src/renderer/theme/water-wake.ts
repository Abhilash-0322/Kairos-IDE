// KAI-352: Bioluminescent Lagoon's algae. Moving the cursor stirs up small points of light that
// flare, drift, and fade behind it. Nothing runs once the last one is out.
const MAX = 150;
const SPACING = 9;
type Speck = { x: number; y: number; vx: number; vy: number; age: number; life: number; size: number; tint: number };

export class Wake {
  readonly #canvas = document.createElement("canvas");
  readonly #sprites: HTMLCanvasElement[];
  #specks: Speck[] = [];
  #frame = 0;
  #last = 0;
  #at: { x: number; y: number } | null = null;
  #left = 0;
  #scale = 1;
  constructor(host: HTMLElement, colors: readonly (readonly [number, number, number])[]) {
    this.#canvas.className = "kw-wake";
    host.append(this.#canvas);
    this.#sprites = colors.map(([r, g, b]) => {
      const el = document.createElement("canvas"), paint = el.getContext("2d");
      el.width = el.height = 64;
      if (paint !== null) {
        const glow = paint.createRadialGradient(32, 32, 0, 32, 32, 32);
        for (const [at, a] of [[0, 1], [0.08, 0.75], [0.2, 0.22], [0.55, 0.06], [1, 0]] as const) glow.addColorStop(at, `rgba(${r}, ${g}, ${b}, ${a})`);
        paint.fillStyle = glow; paint.fillRect(0, 0, 64, 64);
      }
      return el;
    });
  }
  /** The cursor is at x, y; `strength` 0 to 1 dims the light. */
  move(x: number, y: number, strength: number): void {
    const from = this.#at;
    this.#at = { x, y };
    if (from === null || strength <= 0) return;
    const dx = x - from.x, dy = y - from.y, far = Math.hypot(dx, dy);
    if (far > 400) { this.#left = 0; return; } // It came back in somewhere else.
    this.#left += far;
    const push = Math.min(1, far / 40);
    while (this.#left >= SPACING) {
      this.#left -= SPACING;
      if (this.#specks.length >= MAX) this.#specks.shift();
      const t = Math.random(), a = Math.random() * Math.PI * 2, off = Math.random() ** 1.6 * 24;
      this.#specks.push({
        x: from.x + dx * t + Math.cos(a) * off, y: from.y + dy * t + Math.sin(a) * off,
        vx: (dx / (far || 1)) * push * 26 + Math.cos(a) * 14, vy: (dy / (far || 1)) * push * 26 + Math.sin(a) * 14,
        age: 0, life: 0.7 + Math.random() * 1.3, size: (8 + Math.random() ** 2 * 24) * (0.6 + strength * 0.4), tint: Math.floor(Math.random() * this.#sprites.length),
      });
    }
    if (this.#frame === 0 && this.#specks.length > 0) { this.#fit(); this.#last = performance.now(); this.#frame = requestAnimationFrame(this.#draw); }
  }
  clear(): void { cancelAnimationFrame(this.#frame); this.#frame = 0; this.#specks = []; this.#canvas.width = this.#canvas.height = 0; this.#at = null; }
  #fit(): void {
    this.#scale = Math.min(1.5, globalThis.devicePixelRatio || 1);
    const w = Math.round(innerWidth * this.#scale), h = Math.round(innerHeight * this.#scale);
    if (this.#canvas.width !== w || this.#canvas.height !== h) { this.#canvas.width = w; this.#canvas.height = h; }
  }
  readonly #draw = (t: number): void => {
    const paint = this.#canvas.getContext("2d"), dt = Math.min(0.05, Math.max(0, (t - this.#last) / 1000));
    this.#last = t;
    if (paint === null) { this.#frame = 0; return; }
    paint.setTransform(this.#scale, 0, 0, this.#scale, 0, 0);
    // Only where light was: clearing the whole window each frame is what would cost.
    for (const s of this.#specks) paint.clearRect(s.x - s.size - 2, s.y - s.size - 2, s.size * 2 + 4, s.size * 2 + 4);
    for (const s of this.#specks) { s.age += dt; s.x += s.vx * dt; s.y += s.vy * dt; s.vx *= 1 - 2.2 * dt; s.vy *= 1 - 2.2 * dt; }
    this.#specks = this.#specks.filter((s) => s.age < s.life);
    paint.globalCompositeOperation = "lighter";
    for (const s of this.#specks) {
      const p = s.age / s.life;
      paint.globalAlpha = 0.85 * Math.min(1, p * 9) * (1 - p) ** 1.7;
      paint.drawImage(this.#sprites[s.tint]!, s.x - s.size, s.y - s.size, s.size * 2, s.size * 2);
    }
    paint.globalAlpha = 1; paint.globalCompositeOperation = "source-over";
    this.#frame = this.#specks.length > 0 ? requestAnimationFrame(this.#draw) : 0;
    if (this.#frame === 0) paint.clearRect(0, 0, innerWidth, innerHeight);
  };
}
