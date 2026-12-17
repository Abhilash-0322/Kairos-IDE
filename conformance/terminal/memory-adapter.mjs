// A second TerminalStateAdapter with no engine at all (KAI-007 R1, M3-C22).
// It models a tiny VT subset in memory: printable ASCII, CR, LF, BS, CUP, ED 2,
// and DA1. Its snapshot re-renders the grid; it never replays received bytes.
// The contract suite runs against it and the headless adapter alike, which
// shows the public API leaks nothing engine-specific.
import { createHash, randomUUID } from "node:crypto";

// Built from a string so no control character sits in a regex literal.
const CSI_RE = new RegExp(`^${String.fromCharCode(27)}\\[([0-9;]*)([A-Za-z])`);

const RETRYABLE = { parser_carry_over_cap: true, over_cap: false, probe_failed: false, engine_error: false, tail_expired: true };

class MemoryModel {
  constructor(spec) {
    this.spec = { ...spec };
    this.cols = spec.cols;
    this.rows = spec.rows;
    this.nextSeq = spec.firstSeq;
    this.appliedSeq = spec.firstSeq - 1;
    this.grid = Array.from({ length: spec.rows }, () => Array(spec.cols).fill(" "));
    this.x = 0;
    this.y = 0;
    this.listeners = new Set();
    this.closed = false;
    this.pending = "";
  }

  apply(event) {
    if (this.closed) return Promise.reject(Object.assign(new Error("E_CLOSED: model is closed"), { code: "E_CLOSED" }));
    if (event.seq !== this.nextSeq) {
      return Promise.reject(Object.assign(new Error(`E_SEQ_ORDER: expected seq ${this.nextSeq}, got ${event.seq}`), { code: "E_SEQ_ORDER" }));
    }
    this.nextSeq += 1;
    if (event.kind === "resize") {
      this.grid = Array.from({ length: event.rows }, (_, r) => Array.from({ length: event.cols }, (_, c) => this.grid[r]?.[c] ?? " "));
      this.cols = event.cols;
      this.rows = event.rows;
      this.x = Math.min(this.x, this.cols - 1);
      this.y = Math.min(this.y, this.rows - 1);
    } else {
      this.feed(new TextDecoder().decode(event.bytes), event.replay, event.seq);
    }
    this.appliedSeq = event.seq;
    return Promise.resolve();
  }

  feed(text, replay, seq) {
    const data = this.pending + text;
    this.pending = "";
    for (let i = 0; i < data.length; i++) {
      const ch = data[i];
      if (ch === "\x1b") {
        const m = CSI_RE.exec(data.slice(i));
        if (!m) {
          this.pending = data.slice(i);
          return;
        }
        i += m[0].length - 1;
        const params = m[1].split(";").map((p) => Number(p) || 0);
        if (m[2] === "H") {
          this.y = Math.min(Math.max((params[0] || 1) - 1, 0), this.rows - 1);
          this.x = Math.min(Math.max((params[1] || 1) - 1, 0), this.cols - 1);
        } else if (m[2] === "J" && params[0] === 2) {
          this.grid = this.grid.map((row) => row.map(() => " "));
        } else if (m[2] === "c" && !replay) {
          const reply = new TextEncoder().encode("\x1b[?1;2c");
          for (const listener of this.listeners) listener(reply, seq);
        }
      } else if (ch === "\r") this.x = 0;
      else if (ch === "\n") this.y = Math.min(this.y + 1, this.rows - 1);
      else if (ch === "\b") this.x = Math.max(this.x - 1, 0);
      else if (ch >= " " && ch <= "~") {
        this.grid[this.y][this.x] = ch;
        this.x = Math.min(this.x + 1, this.cols - 1);
      }
    }
  }

  snapshot(opts) {
    if (this.closed) return Promise.reject(Object.assign(new Error("E_CLOSED: model is closed"), { code: "E_CLOSED" }));
    if (!(opts.maxBytes > 0) || opts.maxBytes > 8_388_608 || !(opts.waitMs >= 0) || opts.waitMs > 500) {
      return Promise.reject(Object.assign(new Error("E_INVALID_ARGUMENT"), { code: "E_INVALID_ARGUMENT" }));
    }
    const text = `\x1b[H${this.grid.map((row) => row.join("")).join("\r\n")}\x1b[${this.y + 1};${this.x + 1}H${this.pending}`;
    const payload = new TextEncoder().encode(text);
    if (payload.length > opts.maxBytes) {
      return Promise.resolve({ ok: false, status: "unfaithful", reason: "over_cap", retryable: RETRYABLE.over_cap });
    }
    const meta = {
      session_id: this.spec.key?.session_id ?? "",
      runtime_epoch: this.spec.key?.runtime_epoch ?? 0,
      snapshot_id: randomUUID(),
      format: 1,
      seq: this.appliedSeq,
      cols: this.cols,
      rows: this.rows,
      bytes: payload.length,
      chunks: Math.max(1, Math.ceil(payload.length / 262_144)),
      sha256: createHash("sha256").update(payload).digest("hex"),
      fidelity: this.spec.fidelity,
      approximations: [],
      scrollback_rows: 0,
      scrollback_dropped_rows: 0,
      active_buffer: "normal",
      sync_active: false,
      carry_bytes: new TextEncoder().encode(this.pending).length,
      engine: { name: "memory", version: "1", adapter_version: "1" },
      captured_at: new Date().toISOString(),
    };
    return Promise.resolve({ ok: true, meta, payload });
  }

  status() {
    return { appliedSeq: this.appliedSeq, cols: this.cols, rows: this.rows, fidelity: this.spec.fidelity, activeBuffer: "normal" };
  }

  onReply(listener) {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  close() {
    this.closed = true;
    this.listeners.clear();
  }
}

export function createMemoryAdapter() {
  return {
    engine: { name: "memory", version: "1", adapterVersion: "1" },
    selfTest: () => ({ ok: true, failed: [] }),
    open: (spec) => new MemoryModel(spec),
  };
}
