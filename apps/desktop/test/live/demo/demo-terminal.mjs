// One demo terminal session, as the PTY host and kairosd present it on a
// `terminal` connection (M4 section 6.4; M3 section 9): a snapshot on attach,
// contiguous output sequence numbers, a writer lease, input acks, resizes, and
// exit. A tiny line shell echoes input so typing in the view works.
import { refuse, sha256Hex } from "./demo-errors.mjs";
import { SHELL_PROMPT } from "./demo-fixtures.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const CHUNK_BYTES = 65_536;
// Built from code points: a control character in a regex literal trips lint.
const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const CSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
/** Any escape sequence a terminal sends as input: CSI, SS3, OSC, or a two-byte escape. */
const INPUT_ESCAPES = new RegExp(`${ESC}(\\[[0-9;?<>]*[ -/]*[@-~]|O.|\\][^${BEL}]*${BEL}|.)?`, "g");
const stripAnsi = (text) => text.replace(CSI, "");

export class DemoSession {
  history = "";
  headSeq = 0;
  state = "running";
  exit = null;
  /** Connection to its view_id, for every attached view. */
  views = new Map();
  leaseHolder = null;
  leaseGen = 0;
  line = "";

  constructor({ key, cols = 100, rows = 30, transcript, later, streamMs }) {
    this.key = key;
    this.cols = cols;
    this.rows = rows;
    this.later = later;
    this.streamMs = streamMs;
    this.history = transcript === null ? "" : transcript.screen.map((text) => `${text}\r\n`).join("");
    this.pending = transcript === null ? [] : [...transcript.stream];
    this.prompt = transcript?.prompt === true;
    const lines = transcript === null ? [] : [...transcript.screen, ...transcript.stream].map((text) => stripAnsi(text).trimEnd()).filter(Boolean);
    /** The transcript's last visible line, so a caller can tell the replay finished. */
    this.tail = lines.at(-1) ?? "";
    if (this.history === "") this.history = SHELL_PROMPT;
  }

  view() {
    return { ...this.key, cols: this.cols, rows: this.rows, state: this.state, head_seq: this.headSeq, fidelity: "declared",
      lease_gen: this.leaseHolder === null ? null : this.leaseGen, exit: this.exit, remediation: null };
  }

  async #snapshot(connection) {
    const payload = encoder.encode(this.history);
    const seq = this.headSeq;
    const { cols, rows } = this;
    const meta = {
      ...this.key, snapshot_id: `${this.key.session_id.slice(0, 24)}${String(seq).padStart(12, "0")}`, format: 1, seq, cols, rows,
      bytes: payload.length, chunks: Math.ceil(payload.length / CHUNK_BYTES), sha256: await sha256Hex(payload), fidelity: "declared",
      approximations: [], scrollback_rows: 0, scrollback_dropped_rows: 0, active_buffer: "normal", sync_active: false, carry_bytes: 0,
      engine: { name: "kairos-demo", version: "1", adapter_version: "1" }, captured_at: new Date().toISOString(),
    };
    this.later(() => {
      for (let index = 0; index < meta.chunks; index += 1) {
        connection.binary("snapshot_chunk", this.key, index, payload.slice(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES));
      }
    }, 0);
    return meta;
  }

  async attach(connection, viewId) {
    // Join before the digest runs: output emitted meanwhile reaches this view and
    // is dropped by it when the snapshot already covers its sequence.
    this.views.set(connection, viewId);
    const snapshot = await this.#snapshot(connection);
    this.later(() => this.#replay(), this.streamMs);
    return { mode: "snapshot", snapshot, first_seq: snapshot.seq + 1, dims: { cols: snapshot.cols, rows: snapshot.rows }, lease_gen: null, state: this.state };
  }

  async snapshot(connection) {
    if (!this.views.has(connection)) refuse("E_NOT_ATTACHED", "attach before asking for a snapshot");
    return { snapshot: await this.#snapshot(connection) };
  }

  /** A starting runtime came up: views that attached meanwhile get its output now. */
  run() {
    this.state = "running";
    if (this.views.size > 0) this.later(() => this.#replay(), this.streamMs);
  }

  #replay() {
    if (this.replaying || this.state !== "running" || this.pending.length === 0) return;
    this.replaying = true;
    const next = () => {
      const text = this.pending.shift();
      if (text === undefined || this.state !== "running") { this.replaying = false; return; }
      // A trailing prompt stays on its line, ready for input.
      this.write(this.prompt && this.pending.length === 0 ? text : `${text}\r\n`);
      this.later(next, this.streamMs);
    };
    next();
  }

  write(text) {
    if (this.state !== "running") return;
    this.history += text;
    this.headSeq += 1;
    const bytes = encoder.encode(text);
    for (const connection of this.views.keys()) connection.binary("output", this.key, this.headSeq, bytes);
  }

  acquireLease(connection, viewId, takeover) {
    if (!this.views.has(connection)) refuse("E_NOT_ATTACHED", "attach before asking for the lease");
    if (this.leaseHolder !== null && this.leaseHolder !== viewId && !takeover) refuse("E_LEASE_HELD", "another view holds the writer lease");
    if (this.leaseHolder !== viewId) {
      this.leaseHolder = viewId;
      this.leaseGen += 1;
    }
    return { lease_gen: this.leaseGen };
  }

  #holds(connection, leaseGen) {
    return this.leaseHolder !== null && this.views.get(connection) === this.leaseHolder && leaseGen === this.leaseGen;
  }

  resize(connection, cols, rows, leaseGen) {
    if (!this.#holds(connection, leaseGen)) refuse("E_LEASE_FENCED", "the writer lease moved to another view");
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1) refuse("E_INVALID_ARGUMENT", "cols and rows must be positive");
    this.cols = cols;
    this.rows = rows;
    this.headSeq += 1;
    const seq = this.headSeq;
    for (const view of this.views.keys()) view.push("terminal.resized", { ...this.key, seq, cols, rows });
    return { seq };
  }

  input(connection, inputSeq, leaseGen, payload) {
    const held = this.#holds(connection, leaseGen);
    connection.push("terminal.input_ack", { ...this.key, through_input_seq: inputSeq, ...(held ? {} : { error: "E_LEASE_FENCED" }) });
    if (!held || this.state !== "running") return;
    // Escape sequences (arrows, focus reports, replies) are not part of a line.
    const text = decoder.decode(payload).replace(INPUT_ESCAPES, "");
    let out = "";
    for (const char of text) {
      if (char === "\r") {
        const command = this.line.trim();
        out += "\r\n";
        if (command !== "") out += `demo shell: received "${command}" (nothing runs in the demo)\r\n`;
        out += SHELL_PROMPT;
        this.line = "";
      } else if (char === "\x7f") {
        if (this.line !== "") { this.line = [...this.line].slice(0, -1).join(""); out += "\b \b"; }
      } else if (char === "\x03") {
        out += `^C\r\n${SHELL_PROMPT}`;
        this.line = "";
      } else if (char >= " ") {
        this.line += char;
        out += char;
      }
    }
    if (out !== "") this.write(out);
  }

  detach(connection) {
    const viewId = this.views.get(connection);
    this.views.delete(connection);
    // Closing a connection releases its lease (M4 section 6.4).
    if (viewId !== undefined && viewId === this.leaseHolder) this.leaseHolder = null;
  }

  end(state, exit) {
    if (this.state !== "running" && this.state !== "terminating") return;
    this.state = state;
    const seq = this.headSeq + 1;
    this.exit = { ...exit, final_seq: this.headSeq };
    for (const view of this.views.keys()) view.push("terminal.exit", { ...this.key, seq, exit: this.exit });
  }
}
