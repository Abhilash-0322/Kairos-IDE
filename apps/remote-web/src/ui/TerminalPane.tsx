// The agent's terminal on the phone (strategy 4.3 item 3; M15 section 5).
// xterm renders, the shared ClientBinding verifies and installs snapshots,
// and TerminalStream (copied from the desktop) orders the stream; bytes stay
// out of React state. Differences from the desktop's TerminalView:
//
// - Read-only by default. xterm's own keyboard input is off; typing goes
//   through the key bar and input line, and only while this view holds the
//   writer lease after Take control.
// - The Mac's grid is kept, never resized from the phone (see terminal.ts):
//   the font scales so the Mac's columns fit the screen width.
// - Reconnects follow the control connection: when the app comes back
//   online (a new link generation) the view reattaches from the last
//   applied sequence, so the screen continues rather than repainting.
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import * as xtermNS from "@xterm/xterm";
import { createClientBinding } from "@kairos/terminal-state/client-binding";
import type { ClientBinding, ClientTerminal } from "@kairos/terminal-state/types";
import type { KairosBridge, TerminalKey, TerminalPort } from "../bridge-types.js";
import { SNAPSHOT_MAX_BYTES, TerminalStream } from "../terminal-stream.js";
import { mirrorInlineStyles } from "./csp-styles.js";

const xtermModule = xtermNS as Record<string, unknown>;
const TerminalCtor = (xtermModule["Terminal"] ?? (xtermModule["default"] as Record<string, unknown>)["Terminal"]) as typeof import("@xterm/xterm").Terminal;

const FONT = "Menlo, ui-monospace, SFMono-Regular, monospace";
const SNAPSHOT_TRIES = 3;
const NOT_READY_RETRY_MS = 500;
/** Menlo's advance is about 0.6 em. */
const CELL_WIDTH_EM = 0.6;

export type ControlState = "read-only" | "requesting" | "held" | "held-elsewhere" | "returned" | "unavailable";

export type TerminalHandle = {
  takeControl(takeover: boolean): void;
  release(): void;
  send(text: string): void;
};

/** The largest font, at most 13 px and at least 5 px, that fits `cols` in `width`. */
export function fitFontSize(width: number, cols: number): number {
  if (!(width > 0) || !(cols > 0)) return 13;
  return Math.max(5, Math.min(13, Math.floor((width / (cols * CELL_WIDTH_EM)) * 10) / 10));
}

type PortMsg = Record<string, unknown>;

export const TerminalPane = forwardRef<TerminalHandle, {
  bridge: KairosBridge;
  viewKey: TerminalKey;
  /** The control connection's generation while online, else null. */
  linkGeneration: number | null;
  onControl: (state: ControlState) => void;
}>(function TerminalPane(props, ref) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<{ text: string; bad: boolean } | null>(null);
  const api = useRef<{ port: TerminalPort | null; reconnect: (() => void) | null; connectIfIdle: (() => void) | null; lease: boolean; generation: number | null }>({ port: null, reconnect: null, connectIfIdle: null, lease: false, generation: null });
  const onControl = useRef(props.onControl);
  onControl.current = props.onControl;

  useImperativeHandle(ref, () => ({
    takeControl: (takeover) => { if (api.current.port !== null) { onControl.current("requesting"); api.current.port.post({ kind: "lease", takeover }); } },
    release: () => {
      // No lease.release exists (M4 section 6.4): closing the connection ends
      // the lease, and the view reattaches read-only from where it was.
      api.current.lease = false;
      onControl.current("read-only");
      api.current.port?.post({ kind: "release" });
      api.current.reconnect?.();
    },
    send: (text) => {
      if (!api.current.lease || api.current.port === null) return;
      const bytes = new TextEncoder().encode(text);
      api.current.port.postTransfer({ kind: "input", bytes: bytes.buffer }, [bytes.buffer]);
    },
  }), []);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null) return;
    // The same object for the component's whole life; cleanup uses this copy.
    const shared = api.current;
    let disposed = false;
    let port: TerminalPort | null = null;
    let snapshotTries = 0;
    let ended = false;
    let notReady: ReturnType<typeof setTimeout> | null = null;
    const term = new TerminalCtor({ fontFamily: FONT, fontSize: 9, disableStdin: true, cursorBlink: false, scrollback: 2_000, allowProposedApi: true,
      theme: { background: "#1e1f24", foreground: "#d7d8dd", cursor: "#1e1f24" } });
    const binding: ClientBinding = createClientBinding(term as unknown as ClientTerminal);
    // Before open: xterm adds its <style> elements while opening.
    const stopMirror = mirrorInlineStyles(container);
    term.open(container);
    const fit = () => { term.options.fontSize = fitFontSize(container.clientWidth - 4, term.cols); };
    const send = (msg: PortMsg) => port?.post(msg);
    const requestSnapshot = () => {
      if (snapshotTries >= SNAPSHOT_TRIES) { setNotice({ text: "Terminal history incomplete (snapshot failed verification)", bad: false }); return; }
      snapshotTries += 1;
      send({ kind: "snapshot", max_bytes: SNAPSHOT_MAX_BYTES });
    };
    const stream = new TerminalStream({
      key: props.viewKey,
      terminal: term as unknown as ClientTerminal,
      binding,
      acknowledge: (seq) => send({ kind: "ack", through_seq: seq }),
      snapshot: requestSnapshot,
      reattach: () => send({ kind: "attach", after_seq: null }),
      gap: (reason) => setNotice({ text: reason, bad: false }),
      ready: () => { snapshotTries = 0; fit(); },
    });
    const setLease = (held: boolean, state: ControlState) => { api.current.lease = held; onControl.current(state); };

    const onMessage = (msg: PortMsg) => {
      if (disposed) return;
      switch (msg["kind"]) {
        case "attached": stream.attached(msg["mode"], msg["snapshot"], msg["first_seq"], msg["dims"]); break;
        case "snapshot_meta": stream.snapshotMeta(msg["meta"]); break;
        case "snapshot_chunk": stream.chunk(msg["index"] as number, new Uint8Array(msg["bytes"] as ArrayBuffer)); break;
        case "output": stream.event({ kind: "output", seq: msg["seq"] as number, bytes: new Uint8Array(msg["bytes"] as ArrayBuffer), replay: false }); break;
        case "resized": stream.event({ kind: "resize", seq: msg["seq"] as number, cols: msg["cols"] as number, rows: msg["rows"] as number }); queueMicrotask(fit); break;
        case "resync": stream.resync(); break;
        case "exit":
          ended = true;
          stream.end(msg["seq"] as number, () => { if (!disposed) { setNotice({ text: "Session ended; the last screen is frozen.", bad: false }); setLease(false, "unavailable"); } });
          break;
        case "lease": setLease(true, "held"); break;
        case "lease_error":
          setLease(false, msg["code"] === "E_ACCESS_LEVEL" ? "unavailable" : "held-elsewhere");
          break;
        case "input_ack":
          if (msg["error"] === "E_LEASE_FENCED") setLease(false, "returned");
          break;
        case "error": {
          const code = msg["code"] as string;
          if (code === "E_LEASE_FENCED") setLease(false, "returned");
          else if (code === "E_SNAPSHOT_UNFAITHFUL") { stream.begin(); requestSnapshot(); }
          else if (code === "E_MODEL_UNAVAILABLE" && msg["request"] === "terminal.snapshot") { setNotice({ text: "Terminal history unavailable for this session", bad: false }); stream.withoutHistory(); }
          else if (code === "E_SESSION_UNKNOWN" || code === "E_STALE_EPOCH" || code === "E_MODEL_UNAVAILABLE") { ended = true; setNotice({ text: "Terminal ended.", bad: true }); setLease(false, "unavailable"); }
          else if (code === "E_NOT_READY" && msg["request"] === "session.attach") {
            // kairosd restarted and is still loading its sessions (KAI-240).
            notReady = setTimeout(() => { notReady = null; if (!disposed && !ended && port !== null) { stream.begin(); send({ kind: "attach", after_seq: null }); } }, NOT_READY_RETRY_MS);
          }
          else if (code === "E_ACCESS_LEVEL") setLease(false, "unavailable");
          else setNotice({ text: `${code} on ${String(msg["request"] ?? "terminal")}`, bad: true });
          break;
        }
        case "closed": {
          const previous = port;
          port = null; api.current.port = null;
          previous?.close();
          if (notReady !== null) { clearTimeout(notReady); notReady = null; }
          stream.begin();
          if (api.current.lease) setLease(false, "returned");
          if (msg["input_dropped"] === true) setNotice({ text: "Some input may not have reached the agent.", bad: true });
          // Reattach once the control connection is back (the generation effect below).
          if (api.current.generation !== null) void connect(stream.resumeSeq);
          break;
        }
      }
    };

    let connecting = false;
    const connect = async (afterSeq: number | null) => {
      if (disposed || ended || connecting || port !== null) return;
      connecting = true;
      snapshotTries = 0;
      stream.begin();
      try {
        const p = await props.bridge.ksp.openTerminal(props.viewKey);
        if (disposed) { p.close(); return; }
        port = p; api.current.port = p;
        p.onMessage((m) => { if (port === p) onMessage(m as PortMsg); });
        p.onClose(() => { if (port === p) onMessage({ kind: "closed" }); });
        p.post({ kind: "attach", after_seq: afterSeq });
        setNotice((n) => (n?.bad ? null : n));
      } catch (error) {
        if (!disposed) setNotice({ text: `Terminal unavailable: ${(error as Error).message}`, bad: true });
      } finally {
        connecting = false;
      }
    };
    api.current.reconnect = () => {
      const previous = port;
      port = null; api.current.port = null;
      previous?.close();
      void connect(stream.resumeSeq);
    };
    api.current.connectIfIdle = () => { if (port === null) void connect(stream.resumeSeq); };

    const resize = new ResizeObserver(() => fit());
    resize.observe(container);
    if (api.current.generation !== null) void connect(null);
    return () => {
      disposed = true;
      if (notReady !== null) clearTimeout(notReady);
      resize.disconnect();
      shared.reconnect = null;
      shared.connectIfIdle = null;
      port?.close();
      shared.port = null;
      shared.lease = false;
      void stream.dispose().finally(() => { term.dispose(); stopMirror(); });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.bridge, props.viewKey.session_id, props.viewKey.runtime_epoch]);

  useEffect(() => {
    api.current.generation = props.linkGeneration;
    if (props.linkGeneration !== null) api.current.connectIfIdle?.();
  }, [props.linkGeneration]);

  return (
    <div className="terminal-wrap">
      {notice !== null ? <div className={`notice${notice.bad ? " bad" : ""}`}>{notice.text}</div> : null}
      <div ref={containerRef} className="terminal" aria-label="Agent terminal" />
    </div>
  );
});
