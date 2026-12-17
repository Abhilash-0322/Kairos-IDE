// M15 section 5.2 (Phase 3, outline 3.2): which renderer draws a terminal.
// The WebGL addon (@xterm/addon-webgl 0.19.0, pinned and patched for
// freezePrototype in KAI-082) attaches only while the terminal is visible and
// is disposed on hide, which returns xterm to its DOM renderer and frees the
// GL context. A lost context, a failed activation, or the force-DOM setting
// leaves the terminal on the DOM renderer. A shared budget caps live contexts,
// because the webview drops its oldest context past an engine cap that is
// unverified for WebKit and WebView2 (master plan M15). No React and no DOM
// here, so node tests drive it with fakes.

export type RendererMode = "webgl" | "dom";
/** Why the terminal is on its current renderer. */
export type RendererReason = "visible" | "hidden" | "forced-dom" | "unsupported" | "context-lost" | "budget" | "loading" | "disposed";

/** At most this many terminals hold a WebGL context at once [Proposed]: the multiplexer attaches six, plus two other panels. */
export const WEBGL_CONTEXT_CAP = 8;

export type Disposable = { dispose(): void };
/** The part of WebglAddon this file uses. */
export type WebglAddonLike = Disposable & { onContextLoss(listener: () => void): Disposable };
/** The part of xterm's Terminal this file uses. */
export type RendererTerminal = { loadAddon(addon: WebglAddonLike): void };

/** Live contexts across every terminal in this window. */
export class ContextBudget {
  private readonly holders = new Set<object>();
  private readonly waiters: (() => void)[] = [];
  readonly cap: number;
  constructor(cap: number) { this.cap = cap; }
  get used(): number { return this.holders.size; }
  tryAcquire(owner: object): boolean {
    if (this.holders.has(owner)) return true;
    if (this.holders.size >= this.cap) return false;
    this.holders.add(owner);
    return true;
  }
  release(owner: object): void {
    if (!this.holders.delete(owner)) return;
    // The next waiting visible terminal retries; it re-registers if it loses again.
    this.waiters.shift()?.();
  }
  wait(retry: () => void): Disposable {
    this.waiters.push(retry);
    return { dispose: () => { const at = this.waiters.indexOf(retry); if (at >= 0) this.waiters.splice(at, 1); } };
  }
}

export const sharedBudget = new ContextBudget(WEBGL_CONTEXT_CAP);

// ---------------------------------------------------------------- force-DOM setting

/** Per-device preference: true keeps every terminal on the DOM renderer. */
export const FORCE_DOM_KEY = "kairos.terminal.forceDom";
const forceDomListeners = new Set<(forceDom: boolean) => void>();

function storage(): Storage | null {
  try { return globalThis.localStorage ?? null; } catch { return null; }
}

export function readForceDom(): boolean {
  try { return storage()?.getItem(FORCE_DOM_KEY) === "1"; } catch { return false; }
}

/** Saves the setting and switches every live terminal at once. */
export function writeForceDom(forceDom: boolean): void {
  try {
    if (forceDom) storage()?.setItem(FORCE_DOM_KEY, "1");
    else storage()?.removeItem(FORCE_DOM_KEY);
  } catch { /* a per-device convenience; live terminals still switch */ }
  for (const listener of [...forceDomListeners]) listener(forceDom);
}

export function onForceDomChange(listener: (forceDom: boolean) => void): Disposable {
  forceDomListeners.add(listener);
  return { dispose: () => { forceDomListeners.delete(listener); } };
}

// ---------------------------------------------------------------- per-terminal controller

/** Set once an activation throws (no WebGL2 in this webview): later terminals skip straight to DOM. */
let webglUnsupported = false;
/** Tests only: forget a previous "unsupported" verdict. */
export function resetWebglSupportForTests(): void { webglUnsupported = false; }

export type RendererState = { mode: RendererMode; reason: RendererReason };

export type RendererOptions = {
  terminal: RendererTerminal;
  createAddon: () => WebglAddonLike | Promise<WebglAddonLike>;
  /** Defaults to the window's shared budget. */
  budget?: ContextBudget;
  forceDom?: boolean;
  onChange?: (state: RendererState) => void;
  onError?: (error: unknown) => void;
};

export class TerminalRenderer {
  private addon: WebglAddonLike | null = null;
  private lossListener: Disposable | null = null;
  private waiting: Disposable | null = null;
  private visible = false;
  private forceDom: boolean;
  private lost = false;
  private disposed = false;
  /** Bumped on every transition, so a slow addon import never attaches after a hide. */
  private generation = 0;
  private current: RendererState = { mode: "dom", reason: "hidden" };

  private readonly opts: RendererOptions;

  constructor(opts: RendererOptions) {
    this.opts = opts;
    this.forceDom = opts.forceDom ?? false;
  }

  get state(): RendererState { return this.current; }
  private get budget(): ContextBudget { return this.opts.budget ?? sharedBudget; }

  setVisible(visible: boolean): void {
    if (this.disposed || visible === this.visible) return;
    this.visible = visible;
    this.update();
  }

  setForceDom(forceDom: boolean): void {
    if (this.disposed || forceDom === this.forceDom) return;
    this.forceDom = forceDom;
    this.update();
  }

  dispose(): void {
    if (this.disposed) return;
    this.release();
    this.disposed = true;
    this.set({ mode: "dom", reason: "disposed" });
  }

  private set(state: RendererState): void {
    if (state.mode === this.current.mode && state.reason === this.current.reason) return;
    this.current = state;
    this.opts.onChange?.(state);
  }

  /** Why WebGL cannot attach now, or null when it may. */
  private blocker(): RendererReason | null {
    if (!this.visible) return "hidden";
    if (this.forceDom) return "forced-dom";
    if (this.lost) return "context-lost";
    if (webglUnsupported) return "unsupported";
    return null;
  }

  private update(): void {
    const blocked = this.blocker();
    if (blocked !== null) {
      this.release();
      this.set({ mode: "dom", reason: blocked });
      return;
    }
    if (this.addon !== null || this.current.reason === "loading") return;
    this.attach();
  }

  private attach(): void {
    this.waiting?.dispose();
    this.waiting = null;
    if (!this.budget.tryAcquire(this)) {
      this.set({ mode: "dom", reason: "budget" });
      this.waiting = this.budget.wait(() => { this.waiting = null; if (!this.disposed) this.update(); });
      return;
    }
    const generation = ++this.generation;
    this.set({ mode: "dom", reason: "loading" });
    let created: WebglAddonLike | Promise<WebglAddonLike>;
    try { created = this.opts.createAddon(); } catch (error) { this.failed(generation, error); return; }
    Promise.resolve(created).then((addon) => {
      if (generation !== this.generation || this.disposed || this.blocker() !== null) {
        // Hidden, disposed, or switched while the addon loaded: never attach it.
        addon.dispose();
        return;
      }
      try { this.opts.terminal.loadAddon(addon); } catch (error) { try { addon.dispose(); } catch { /* already torn down */ } this.failed(generation, error); return; }
      this.addon = addon;
      this.lossListener = addon.onContextLoss(() => this.contextLost(addon));
      this.set({ mode: "webgl", reason: "visible" });
    }, (error: unknown) => this.failed(generation, error));
  }

  private failed(generation: number, error: unknown): void {
    if (generation !== this.generation) return;
    webglUnsupported = true;
    this.budget.release(this);
    this.opts.onError?.(error);
    this.set({ mode: "dom", reason: "unsupported" });
  }

  private contextLost(addon: WebglAddonLike): void {
    if (this.addon !== addon) return;
    // Sticky for this view's life: the GPU took the context back under pressure.
    this.lost = true;
    this.release();
    this.set({ mode: "dom", reason: "context-lost" });
  }

  /** Disposing the addon puts xterm back on its DOM renderer and frees the context. */
  private release(): void {
    this.generation += 1;
    this.waiting?.dispose();
    this.waiting = null;
    this.lossListener?.dispose();
    this.lossListener = null;
    const addon = this.addon;
    this.addon = null;
    if (addon !== null) {
      try { addon.dispose(); } catch (error) { this.opts.onError?.(error); }
    }
    this.budget.release(this);
  }
}
