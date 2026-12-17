// TerminalStateAdapter over @xterm/headless 6.0.0 and addon-serialize 0.14.0.
// This file and engine-probe.ts are the only modules that touch the engine.
import { createHash, randomUUID } from "node:crypto";
import { SerializeAddon } from "@xterm/addon-serialize";
import headlessModule from "@xterm/headless";
import { learnCharsets, penObject, ProbeError, readEngineState, writeSyncForProbe } from "./engine-probe.js";
import { GroundTracker } from "./ground-tracker.js";
import { SessionPalette, validatePalette } from "./palette.js";
import { serializeBuffer, type ContentBuffer } from "./content-serializer.js";
import { buildPayload, type PublicBuffer, type PublicModes, type RestoreItem, type SerializeFn } from "./snapshot.js";
import {
  TerminalStateError,
  type Disposable,
  type ModelSpec,
  type ModelStatus,
  type SelfTestResult,
  type SnapshotMeta,
  type SnapshotOptions,
  type SnapshotResult,
  type StreamEvent,
  type TerminalModel,
  type TerminalStateAdapter,
  type UnfaithfulReason,
} from "./types.js";

const { Terminal } = headlessModule;
type HeadlessTerminal = InstanceType<typeof Terminal>;

export const ENGINE = { name: "@xterm/headless", version: "6.0.0", serializer: "@xterm/addon-serialize@0.14.0" } as const;
export const ADAPTER_VERSION = "0.1.0";

/** M3 section 10. */
export const LIMITS = {
  scrollbackLines: 2000,
  snapshotMaxBytes: 8_388_608,
  carryMaxBytes: 65_536,
  waitMsDefault: 100,
  waitMsMax: 500,
  maxSnapshotChunk: 262_144,
} as const;

const RETRYABLE: Record<UnfaithfulReason, boolean> = {
  parser_carry_over_cap: true,
  over_cap: false,
  probe_failed: false,
  engine_error: false,
  tail_expired: true,
};

export type EngineOptions = { cols: number; rows: number; scrollback: number };
/**
 * Builds an engine terminal. Typed as `unknown` so the public options name no
 * @xterm/* type (M3-C22); only tests replace it, to simulate engine drift.
 */
export type TerminalFactory = (options: EngineOptions) => unknown;

export const defaultTerminalFactory = (options: EngineOptions): unknown =>
  new Terminal({
    cols: options.cols,
    rows: options.rows,
    scrollback: options.scrollback,
    allowProposedApi: true,
    logLevel: "off",
    // M3 section 8: XTWINOPS 18 is answered by the engine.
    windowOptions: { getWinSizeChars: true },
  });

export type HeadlessAdapterOptions = {
  /** Test seam for M3-C19: a factory whose terminals drift from the pinned engine. */
  terminalFactory?: TerminalFactory;
  /** Test seam for disable-and-fail tests (M3-C6, C7, C17, C18). Never set in production. */
  disabledRestore?: Iterable<RestoreItem>;
  /**
   * Content serializer. "extended" is the default: the adapter-owned port of
   * addon-serialize's string handler that also preserves underline style and
   * colour (KAI-007 amendment A1, approved 2026-11-12). "addon-serialize" is
   * the pinned upstream path, kept for the differential test and comparison
   * runs; it does not meet M3 section 4's SGR guarantee on its own.
   */
  contentSerializer?: "addon-serialize" | "extended";
};

function unfaithful(reason: UnfaithfulReason): SnapshotResult {
  return { ok: false, status: "unfaithful", reason, retryable: RETRYABLE[reason] };
}

/** Runs every private read against known sequences on a scratch terminal. */
function runSelfTest(factory: TerminalFactory): SelfTestResult {
  const failed: string[] = [];
  const check = (name: string, fn: () => boolean): void => {
    try {
      if (!fn()) {
        failed.push(name);
      }
    } catch (error) {
      failed.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const scratch = (): unknown => factory({ cols: 20, rows: 6, scrollback: 10 });
  check("charset table", () => {
    learnCharsets(() => scratch());
    return true;
  });
  check("margins", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[2;5r");
    const s = readEngineState(t);
    return s.normal.scrollTop === 1 && s.normal.scrollBottom === 4;
  });
  check("mouse encoding", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[?1006h");
    const a = readEngineState(t).mouseEncoding === "SGR";
    writeSyncForProbe(t, "\x1b[?1016h");
    return a && readEngineState(t).mouseEncoding === "SGR_PIXELS";
  });
  check("cursor visibility", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[?25l");
    return readEngineState(t).cursorHidden;
  });
  check("cursor style", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[4 q");
    const s = readEngineState(t);
    return s.cursorStyle === "underline" && s.cursorStyleBlink === false;
  });
  check("saved cursor", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[3;5H\x1b[1;31m\x1b(0\x1b7\x1b[0m\x1b(B\x1b[H");
    const s = readEngineState(t).normal;
    return s.savedX === 4 && s.savedY === 2 && s.savedAttr.fg !== 0 && s.savedCharset === "0";
  });
  check("charsets", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b)0\x1b*A\x0e");
    const s = readEngineState(t);
    return s.charsets[1] === "0" && s.charsets[2] === "A" && s.glevel === 1 && s.charset === "0";
  });
  check("tab stops", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[3g\x1b[5G\x1bH");
    const tabs = readEngineState(t).normal.tabs;
    return tabs.length === 1 && tabs[0] === 4;
  });
  check("pen", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[1;4:3;38;2;1;2;3m");
    const pen = readEngineState(t).pen;
    return (pen.fg & 0xffffff) === 0x010203 && pen.underlineStyle === 3;
  });
  check("pen extended colour", () => {
    // F7: SGR 58 sets _curAttrData.extended without the bg HAS_EXTENDED bit.
    const t = scratch();
    writeSyncForProbe(t, "\x1b[58:5:196m");
    const pen = readEngineState(t).pen;
    return pen.underlineColor === (0x2000000 | 196);
  });
  check("synchronized output", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[?2026h");
    return readEngineState(t).synchronizedOutput;
  });
  check("alternate buffer", () => {
    const t = scratch();
    writeSyncForProbe(t, "\x1b[?1049h\x1b[3;4r");
    const s = readEngineState(t);
    return s.activeBuffer === "alternate" && s.alt.scrollTop === 2 && s.normal.scrollTop === 0;
  });
  return { ok: failed.length === 0, failed };
}

/** Checks a ModelSpec; throws E_INVALID_ARGUMENT, or a palette error. */
export function validateModelSpec(spec: ModelSpec): void {
  if (!Number.isInteger(spec.firstSeq) || spec.firstSeq < 1) {
    throw new TerminalStateError("E_INVALID_ARGUMENT", "firstSeq must be a positive integer");
  }
  if (spec.scrollbackLines < 0 || spec.scrollbackLines > LIMITS.scrollbackLines) {
    throw new TerminalStateError("E_INVALID_ARGUMENT", `scrollbackLines must be 0 to ${LIMITS.scrollbackLines}`);
  }
  if (!Number.isInteger(spec.cols) || !Number.isInteger(spec.rows) || spec.cols < 1 || spec.rows < 1) {
    throw new TerminalStateError("E_INVALID_ARGUMENT", "cols and rows must be positive integers");
  }
  validatePalette(spec.palette);
}

class HeadlessModel implements TerminalModel {
  private readonly _term: HeadlessTerminal;
  private readonly _serializer: InstanceType<typeof SerializeAddon>;
  private readonly _tracker = new GroundTracker();
  private readonly _palette: SessionPalette;
  private readonly _spec: ModelSpec;
  private _nextSeq: number;
  private _appliedSeq: number;
  private _chain: Promise<void> = Promise.resolve();
  private _replay = false;
  private _currentSeq = 0;
  private _blinkTouched = false;
  private _closed = false;
  private readonly _listeners = new Set<(bytes: Uint8Array, afterSeq: number) => void>();
  private readonly _boundaryWaiters = new Set<() => void>();
  private readonly _disposables: Disposable[] = [];
  private readonly _encoder = new TextEncoder();

  private readonly _probeOk: () => boolean;
  private readonly _disabled: ReadonlySet<RestoreItem>;
  private readonly _serialize: SerializeFn;

  constructor(
    spec: ModelSpec,
    factory: TerminalFactory,
    probeOk: () => boolean,
    disabled: ReadonlySet<RestoreItem>,
    contentSerializer: "addon-serialize" | "extended",
  ) {
    this._probeOk = probeOk;
    this._disabled = disabled;
    validateModelSpec(spec);
    this._spec = { ...spec };
    this._nextSeq = spec.firstSeq;
    this._appliedSeq = spec.firstSeq - 1;
    this._palette = new SessionPalette(spec.palette);
    this._term = factory({ cols: spec.cols, rows: spec.rows, scrollback: spec.scrollbackLines }) as HeadlessTerminal;
    this._serializer = new SerializeAddon();
    this._term.loadAddon(this._serializer);
    this._serialize = contentSerializer === "extended" ? (options) => this._serializeExtended(options) : (options) => this._serializer.serialize(options);
    this._disposables.push(
      this._term.onData((data) => this._emit(this._encoder.encode(data))),
      this._term.onBinary((data) => this._emit(Uint8Array.from(data, (ch) => ch.charCodeAt(0) & 0xff))),
    );
    const parser = this._term.parser;
    // ?12 writes a terminal option. Restore it only when the application set it,
    // so a viewer's own blink preference survives otherwise.
    const touchBlink = (params: (number | number[])[]): boolean => {
      if (params.includes(12)) {
        this._blinkTouched = true;
      }
      return false;
    };
    this._disposables.push(
      parser.registerCsiHandler({ prefix: "?", final: "h" }, touchBlink),
      parser.registerCsiHandler({ prefix: "?", final: "l" }, touchBlink),
      parser.registerOscHandler(4, (data) => this._reply(this._palette.osc4(data))),
      parser.registerOscHandler(10, (data) => this._reply(this._palette.oscDynamic(10, data))),
      parser.registerOscHandler(11, (data) => this._reply(this._palette.oscDynamic(11, data))),
      parser.registerOscHandler(12, (data) => this._reply(this._palette.oscDynamic(12, data))),
      ...[104, 110, 111, 112].map((ident) =>
        parser.registerOscHandler(ident, (data) => {
          this._palette.reset(ident, data);
          return false;
        }),
      ),
    );
  }

  private _reply(result: { reply: string; query: boolean }): boolean {
    if (result.reply) {
      this._emit(this._encoder.encode(result.reply));
    }
    // Set forms fall through to the engine's own handler; queries stop here.
    return result.query;
  }

  private _emit(bytes: Uint8Array): void {
    if (this._replay || this._closed) {
      return;
    }
    for (const listener of this._listeners) {
      listener(bytes, this._currentSeq);
    }
  }

  apply(event: StreamEvent): Promise<void> {
    if (this._closed) {
      return Promise.reject(new TerminalStateError("E_CLOSED", "model is closed"));
    }
    if (event.seq !== this._nextSeq) {
      return Promise.reject(new TerminalStateError("E_SEQ_ORDER", `expected seq ${this._nextSeq}, got ${event.seq}`));
    }
    if (event.kind === "resize" && (!Number.isInteger(event.cols) || !Number.isInteger(event.rows) || event.cols < 1 || event.rows < 1)) {
      return Promise.reject(new TerminalStateError("E_INVALID_ARGUMENT", "resize needs positive integer dimensions"));
    }
    this._nextSeq += 1;
    const run = this._chain.then(() => this._applyNow(event));
    this._chain = run.catch(() => undefined);
    return run;
  }

  private _applyNow(event: StreamEvent): Promise<void> {
    if (event.kind === "resize") {
      this._term.resize(event.cols, event.rows);
      this._spec.cols = event.cols;
      this._spec.rows = event.rows;
      this._settle(event.seq);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this._currentSeq = event.seq;
      this._replay = event.replay;
      // The write callback is the flow control (M3 section 3, rule 3).
      this._term.write(event.bytes, () => {
        this._tracker.feed(event.bytes);
        this._replay = false;
        this._settle(event.seq);
        resolve();
      });
    });
  }

  private _settle(seq: number): void {
    this._appliedSeq = seq;
    for (const waiter of [...this._boundaryWaiters]) {
      waiter();
    }
  }

  private _nextBoundary(timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this._boundaryWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, timeoutMs));
      this._boundaryWaiters.add(done);
    });
  }

  snapshot(opts: SnapshotOptions): Promise<SnapshotResult> {
    if (this._closed) {
      return Promise.reject(new TerminalStateError("E_CLOSED", "model is closed"));
    }
    if (!(opts.maxBytes > 0) || opts.maxBytes > LIMITS.snapshotMaxBytes || !(opts.waitMs >= 0) || opts.waitMs > LIMITS.waitMsMax) {
      return Promise.reject(new TerminalStateError("E_INVALID_ARGUMENT", "maxBytes must be 1 to 8,388,608 and waitMs 0 to 500"));
    }
    // Capture between apply completions, so the snapshot sees exactly the events through N.
    return this._chain.then(() => this._snapshotWhenReady(opts));
  }

  private async _snapshotWhenReady(opts: SnapshotOptions): Promise<SnapshotResult> {
    if (!this._probeOk()) {
      return unfaithful("probe_failed");
    }
    // One deadline shared by the ground wait and the synchronized-output wait (M3 sections 5.2, 5.3).
    const deadline = performance.now() + opts.waitMs;
    try {
      for (;;) {
        const syncActive = this._term.modes.synchronizedOutputMode;
        const carryOver = this._tracker.carryLength > LIMITS.carryMaxBytes;
        const remaining = deadline - performance.now();
        if ((!syncActive && !carryOver) || remaining <= 0) {
          return carryOver ? unfaithful("parser_carry_over_cap") : this._capture(opts.maxBytes);
        }
        await this._nextBoundary(remaining);
      }
    } catch (error) {
      // Any engine fault becomes an explicit status, never a partial payload (KAI-007 SC14).
      return unfaithful(error instanceof ProbeError ? "probe_failed" : "engine_error");
    }
  }

  private _capture(maxBytes: number): SnapshotResult {
    const state = readEngineState(this._term);
    const buffer = this._term.buffer;
    const normalLength = buffer.normal.length;
    const fullScrollback = Math.max(0, normalLength - this._term.rows);
    const carry = this._disabled.has("parser_carry") ? new Uint8Array(0) : this._tracker.carry();
    let scrollback = fullScrollback;
    for (;;) {
      const built = buildPayload({
        cols: this._term.cols,
        rows: this._term.rows,
        scrollback,
        serialize: this._serialize,
        state,
        modes: this._term.modes as PublicModes,
        activeBuffer: buffer.active as unknown as PublicBuffer,
        normalBuffer: buffer.normal as unknown as PublicBuffer,
        altBuffer: buffer.alternate as unknown as PublicBuffer,
        blinkTouched: this._blinkTouched,
        disabled: this._disabled,
      });
      const text = this._encoder.encode(built.text);
      const payload = new Uint8Array(text.length + carry.length);
      payload.set(text, 0);
      payload.set(carry, text.length);
      if (payload.length <= maxBytes) {
        const approximations = [...built.approximations];
        if (this._palette.changed) approximations.push("palette_set");
        if (scrollback < fullScrollback) approximations.push("scrollback_dropped");
        return { ok: true, meta: this._meta(payload, state.activeBuffer, scrollback, fullScrollback - scrollback, carry.length, approximations), payload };
      }
      if (scrollback === 0) {
        return unfaithful("over_cap");
      }
      scrollback = Math.floor(scrollback / 2);
    }
  }

  private _meta(
    payload: Uint8Array,
    activeBuffer: "normal" | "alternate",
    scrollbackRows: number,
    dropped: number,
    carryBytes: number,
    approximations: string[],
  ): SnapshotMeta {
    return {
      session_id: this._spec.key?.session_id ?? "",
      runtime_epoch: this._spec.key?.runtime_epoch ?? 0,
      snapshot_id: randomUUID(),
      format: 1,
      seq: this._appliedSeq,
      cols: this._term.cols,
      rows: this._term.rows,
      bytes: payload.length,
      chunks: Math.max(1, Math.ceil(payload.length / LIMITS.maxSnapshotChunk)),
      sha256: createHash("sha256").update(payload).digest("hex"),
      fidelity: this._spec.fidelity,
      approximations,
      scrollback_rows: scrollbackRows,
      scrollback_dropped_rows: dropped,
      active_buffer: activeBuffer,
      sync_active: this._term.modes.synchronizedOutputMode && !this._disabled.has("sync_output"),
      carry_bytes: carryBytes,
      engine: { name: ENGINE.name, version: ENGINE.version, adapter_version: ADAPTER_VERSION },
      captured_at: new Date().toISOString(),
    };
  }

  private _serializeExtended(options: { scrollback: number; excludeAltBuffer: boolean }): string {
    const term = this._term;
    const pen = penObject(term);
    let content = serializeBuffer(term.buffer.normal as unknown as ContentBuffer, term.cols, term.rows, options.scrollback, pen);
    if (!options.excludeAltBuffer && term.buffer.active.type === "alternate") {
      content += `\u001b[?1049h\u001b[H${serializeBuffer(term.buffer.alternate as unknown as ContentBuffer, term.cols, term.rows, undefined, pen)}`;
    }
    return content;
  }

  status(): ModelStatus {
    return {
      appliedSeq: this._appliedSeq,
      cols: this._term.cols,
      rows: this._term.rows,
      fidelity: this._spec.fidelity,
      activeBuffer: this._term.buffer.active.type === "alternate" ? "alternate" : "normal",
    };
  }

  onReply(listener: (bytes: Uint8Array, afterSeq: number) => void): Disposable {
    this._listeners.add(listener);
    return { dispose: () => this._listeners.delete(listener) };
  }

  close(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    for (const disposable of this._disposables) {
      disposable.dispose();
    }
    this._listeners.clear();
    this._term.dispose();
  }

  /** Test seam: the engine terminal, for the comparator only. */
  get engineTerminal(): unknown {
    return this._term;
  }

  /** Test seam: the parser carry the next snapshot would append. */
  get carry(): Uint8Array {
    return this._tracker.carry();
  }

  /** Test seam for the R4 assertion: the tracker's view of the parser. */
  get trackerProbe(): { state: number; utf8Interim: number[] } {
    return { state: this._tracker.state, utf8Interim: this._tracker.utf8Pending };
  }
}

export function createHeadlessAdapter(options: HeadlessAdapterOptions = {}): TerminalStateAdapter {
  const factory: TerminalFactory = options.terminalFactory ?? defaultTerminalFactory;
  const disabled = new Set<RestoreItem>(options.disabledRestore ?? []);
  let selfTest: SelfTestResult | null = null;
  const ensureSelfTest = (): SelfTestResult => {
    selfTest ??= runSelfTest(factory);
    return selfTest;
  };
  return {
    engine: { name: ENGINE.name, version: ENGINE.version, adapterVersion: ADAPTER_VERSION },
    selfTest: ensureSelfTest,
    open(spec: ModelSpec): TerminalModel {
      return new HeadlessModel(spec, factory, () => ensureSelfTest().ok, disabled, options.contentSerializer ?? "extended");
    },
  };
}
