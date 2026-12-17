// Client side of the attach contract (M3 sections 3, 8, and 9). It drives a
// visible terminal through a structural interface, so this package never
// imports @xterm/xterm and the binding also runs in a sandboxed renderer: it
// uses only Web Crypto and the terminal's own API.
import {
  TerminalStateError,
  type ApplyOutcome,
  type ClientBinding,
  type ClientTerminal,
  type Dims,
  type Disposable,
  type Snapshot,
  type StreamEvent,
} from "./types.js";

/** XTWINOPS report requests; other CSI t forms stay with the terminal. */
const WINDOW_REPORTS = new Set([11, 13, 14, 15, 16, 18, 19, 20, 21]);

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isQuery(data: string, first: number): boolean {
  // OSC 4 alternates index and spec; OSC 10 to 12 hold one spec per slot.
  const parts = data.split(";");
  return first === 4 ? parts.some((part, i) => i % 2 === 1 && part === "?") : parts.includes("?");
}

/**
 * Swallows every automatic reply the terminal could send for the terminal's
 * whole life, so install, replay, and live output behave the same. The model
 * is the sole source of query replies (M3 section 8).
 */
function suppressReplies(terminal: ClientTerminal): Disposable[] {
  const swallow = (): boolean => true;
  const p = terminal.parser;
  return [
    p.registerCsiHandler({ final: "c" }, swallow), // DA1
    p.registerCsiHandler({ prefix: ">", final: "c" }, swallow), // DA2
    p.registerCsiHandler({ prefix: "=", final: "c" }, swallow), // DA3
    p.registerCsiHandler({ final: "n" }, swallow), // DSR, CPR
    p.registerCsiHandler({ prefix: "?", final: "n" }, swallow), // DECXCPR, DECDSR
    p.registerCsiHandler({ intermediates: "$", final: "p" }, swallow), // DECRQM (ANSI)
    p.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, swallow), // DECRQM (DEC)
    p.registerCsiHandler({ prefix: ">", final: "q" }, swallow), // XTVERSION
    p.registerCsiHandler({ prefix: "?", final: "u" }, swallow), // keyboard protocol query
    p.registerCsiHandler({ final: "t" }, (params) => WINDOW_REPORTS.has(Number(params[0] ?? 0))),
    p.registerDcsHandler({ intermediates: "$", final: "q" }, swallow), // DECRQSS
    p.registerDcsHandler({ intermediates: "+", final: "q" }, swallow), // XTGETTCAP
    p.registerOscHandler(4, (data) => isQuery(data, 4)),
    p.registerOscHandler(10, (data) => isQuery(data, 10)),
    p.registerOscHandler(11, (data) => isQuery(data, 11)),
    p.registerOscHandler(12, (data) => isQuery(data, 12)),
  ];
}

class Binding implements ClientBinding {
  private _appliedSeq = -1;
  private _installed = false;
  private _broken = false;
  private _pending = 0;
  private _drainWaiters: (() => void)[] = [];
  private readonly _parsedListeners = new Set<(seq: number) => void>();
  private readonly _disposables: Disposable[];
  private _disposed = false;
  private readonly _terminal: ClientTerminal;

  constructor(terminal: ClientTerminal) {
    this._terminal = terminal;
    this._disposables = suppressReplies(terminal);
  }

  get appliedSeq(): number {
    return this._appliedSeq;
  }

  async install(snapshot: Snapshot, view: Dims): Promise<void> {
    const { meta, payload } = snapshot;
    if (meta.format !== 1) {
      throw new TerminalStateError("E_FORMAT", `unsupported snapshot format ${String(meta.format)}`);
    }
    if (view.cols !== meta.cols || view.rows !== meta.rows) {
      throw new TerminalStateError("E_DIM_MISMATCH", `view ${view.cols}x${view.rows} differs from snapshot ${meta.cols}x${meta.rows}`);
    }
    if (this._terminal.cols !== meta.cols || this._terminal.rows !== meta.rows) {
      throw new TerminalStateError(
        "E_DIM_MISMATCH",
        `terminal is ${this._terminal.cols}x${this._terminal.rows}; resize it to ${meta.cols}x${meta.rows} before install`,
      );
    }
    if (payload.length !== meta.bytes || (await sha256Hex(payload)) !== meta.sha256) {
      throw new TerminalStateError("E_HASH_MISMATCH", "snapshot payload does not match its sha256");
    }
    this._installed = false;
    this._broken = false;
    await this.drain();
    this._terminal.reset();
    await this._write(payload);
    this._appliedSeq = meta.seq;
    this._installed = true;
  }

  apply(event: StreamEvent): ApplyOutcome {
    if (!this._installed || this._broken || this._disposed) {
      return "gap";
    }
    if (event.seq <= this._appliedSeq) {
      return "duplicate";
    }
    if (event.seq !== this._appliedSeq + 1) {
      // Never parse across a gap; the caller restarts the attach (M3 section 9, stage 6).
      this._broken = true;
      return "gap";
    }
    this._appliedSeq = event.seq;
    const seq = event.seq;
    if (event.kind === "output") {
      void this._write(event.bytes).then(() => this._parsed(seq));
    } else {
      // A resize runs from the write callback, so it lands after earlier output is parsed.
      this._pending += 1;
      this._terminal.write("", () => {
        this._terminal.resize(event.cols, event.rows);
        this._done();
        this._parsed(seq);
      });
    }
    return "applied";
  }

  private _write(data: Uint8Array): Promise<void> {
    this._pending += 1;
    return new Promise((resolve) => {
      this._terminal.write(data, () => {
        this._done();
        resolve();
      });
    });
  }

  private _done(): void {
    this._pending -= 1;
    if (this._pending === 0) {
      const waiters = this._drainWaiters;
      this._drainWaiters = [];
      for (const waiter of waiters) {
        waiter();
      }
    }
  }

  private _parsed(seq: number): void {
    for (const listener of this._parsedListeners) {
      listener(seq);
    }
  }

  onParsed(listener: (seq: number) => void): Disposable {
    this._parsedListeners.add(listener);
    return { dispose: () => this._parsedListeners.delete(listener) };
  }

  drain(): Promise<void> {
    if (this._pending === 0) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this._drainWaiters.push(resolve));
  }

  dispose(): void {
    this._disposed = true;
    for (const disposable of this._disposables) {
      disposable.dispose();
    }
    this._parsedListeners.clear();
  }
}

export function createClientBinding(terminal: ClientTerminal): ClientBinding {
  return new Binding(terminal);
}
