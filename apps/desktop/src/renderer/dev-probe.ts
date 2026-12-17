/// <reference types="vite/client" />
// Live-run probe (M13 section 9.1 CSP test; 1.9a app rows). Loaded only when
// the probe Vite config (test/live/vite.probe.config.mjs) defines
// VITE_KAIROS_PROBE, so production bundles never contain it. It records every
// CSP violation the webview reports and the computed colors of terminal
// cells. Tauri's eval returns no value, and macOS has no WebDriver yet
// (KAI-073 inventory risk 11), so it reports out itself:
// - Dev app (tauri dev): over Vite's HMR socket, and it answers driver
//   commands (probe-client.mjs). Tauri serves no CSP there.
// - Built probe app (tauri build --debug): through the test-only
//   `probe_report` command, with an autopilot that opens the first agent's
//   terminal, because nothing can drive the window from outside.

import type { GridTerminal } from "./probe-grid.js";

type Violation = { directive: string; blocked: string; sample: string; source: string; line: number; at: number };
// KAI-107: terminal ops take an optional session ID; without one they use the
// most recently mounted view, as before (one view at a time outside Supervise).
type Command =
  | { id: number; op: "report" }
  | { id: number; op: "click"; selector: string; text?: string }
  | { id: number; op: "cells" }
  | { id: number; op: "type"; text: string; session?: string }
  | { id: number; op: "reload" }
  | { id: number; op: "terminal"; session?: string }
  | { id: number; op: "set"; selector: string; value: string; within?: string }
  | { id: number; op: "keys"; text: string; session?: string }
  | { id: number; op: "sent" }
  | { id: number; op: "grid"; session?: string }
  | { id: number; op: "mouse"; col: number; row: number; session?: string }
  | { id: number; op: "fault"; kind: "resync" | "gap" | "drop" }
  | { id: number; op: "portlog" }
  | { id: number; op: "uikill" }
  | { id: number; op: "query"; selector: string };

const violations: Violation[] = [];

/** What each relay channel message arrived as (M13 section 9.3 rule 4: ArrayBuffer, never number[]). */
const channelKinds: Record<string, number> = {};
(globalThis as { __kairosChannelTap?: (message: unknown) => void }).__kairosChannelTap = (message) => {
  const kind = message instanceof ArrayBuffer ? "ArrayBuffer"
    : ArrayBuffer.isView(message) ? message.constructor.name
    : Array.isArray(message) ? "number[]"
    : typeof message === "object" && message !== null && (message as { kind?: unknown }).kind === "closed" ? `closed:${String((message as { reason?: unknown }).reason)}`
    : typeof message;
  channelKinds[kind] = (channelKinds[kind] ?? 0) + 1;
};

/** Sets a select or input the way a user edit does, so React's onChange runs (native setter, then input and change). */
function setValue(selector: string, value: string, within?: string): Record<string, unknown> {
  const scope = within === undefined ? document : [...document.querySelectorAll<HTMLElement>(".task")].find((el) => el.textContent?.includes(within));
  const el = scope?.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(selector) ?? null;
  if (el === null) return { set: false };
  // KAI-110 lane 3: textareas too (the project wizard's purpose answers).
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { set: true, value: el.value };
}

/** View-facing port messages (attach modes, closes, lease results) since the last portlog read. */
let portLog: Record<string, unknown>[] = [];
(globalThis as { __kairosPortTap?: (m: Record<string, unknown>) => void }).__kairosPortTap = (m) => {
  seqEvent(m);
  const { snapshot: _snapshot, ...rest } = m;
  portLog.push({ at: Date.now(), ...rest });
  if (portLog.length > 2_000) portLog = portLog.slice(-1_000);
};

// --- KAI-062: UI-kill reconnect measurement (test/live/m15-uikill-reconnect.mjs) ---
// The driver arms a trial on the probe Vite server, then SIGKILLs and relaunches
// the app. On load this page reads the arm, and times from its first KSP connect
// (ksp_open, as SC6's client connect) to the first keystroke echo rendered in
// the focused pane. It also records each view's seqs, so the driver can count
// skipped and doubled ones, and when each other view attached.
const now = (): number => performance.timeOrigin + performance.now();
const opens: Record<string, unknown>[] = [];
(globalThis as { __kairosOpenTap?: (event: Record<string, unknown>) => void }).__kairosOpenTap = (event) => { if (opens.length < 200) opens.push(event); };
type ViewSeqs = { session: string; outputs: number[]; others: { kind: string; seq: number }[]; attaches: { mode: unknown; base: number | null; at: number }[]; resyncs: number; closes: unknown[] };
const viewSeqs = new Map<string, ViewSeqs>();
function seqView(viewId: string, session: string): ViewSeqs {
  let v = viewSeqs.get(viewId);
  if (v === undefined) { v = { session, outputs: [], others: [], attaches: [], resyncs: 0, closes: [] }; viewSeqs.set(viewId, v); }
  return v;
}
(globalThis as { __kairosOutputTap?: (viewId: string, session: string, seq: number, bytes: number) => void }).__kairosOutputTap = (viewId, session, seq) => {
  const v = seqView(viewId, session);
  if (v.session === "") v.session = session;
  if (v.outputs.length < 100_000) v.outputs.push(seq);
};
/** Port messages that carry a seq or restart the stream (the port tap also sees attach replies with their snapshot). */
function seqEvent(m: Record<string, unknown>): void {
  const viewId = m["view_id"];
  if (typeof viewId !== "string") return;
  const v = viewSeqs.get(viewId) ?? (m["kind"] === "attached" ? seqView(viewId, "") : undefined);
  if (v === undefined) return;
  const kind = String(m["kind"]);
  if (kind === "attached") {
    const snap = m["snapshot"] as { seq?: unknown } | null | undefined;
    const base = typeof snap?.seq === "number" ? snap.seq + 1 : typeof m["first_seq"] === "number" ? m["first_seq"] : null;
    v.attaches.push({ mode: m["mode"], base, at: now() });
  } else if (kind === "snapshot_meta") {
    const meta = m["meta"] as { seq?: unknown } | undefined;
    if (typeof meta?.seq === "number") v.attaches.push({ mode: "snapshot_meta", base: meta.seq + 1, at: now() });
  } else if ((kind === "resized" || kind === "exit") && typeof m["seq"] === "number") {
    v.others.push({ kind, seq: m["seq"] });
  } else if (kind === "resync") {
    v.resyncs += 1;
  } else if (kind === "closed") {
    v.closes.push(m["reason"]);
  }
}
/** Skipped and doubled seqs of one view since its first attach: doubled = an output seq handed over twice; skipped = a hole between the attach base and the last seq. */
function seqReport(v: ViewSeqs): Record<string, unknown> {
  const counts = new Map<number, number>();
  for (const seq of v.outputs) counts.set(seq, (counts.get(seq) ?? 0) + 1);
  const doubled = [...counts].filter(([, n]) => n > 1).map(([seq]) => seq);
  const base = v.attaches[0]?.base ?? null;
  const held = new Set([...counts.keys(), ...v.others.map((o) => o.seq)]);
  const last = Math.max(-1, ...held);
  const skipped: number[] = [];
  if (base !== null) for (let seq = base; seq <= last && skipped.length < 50; seq += 1) if (!held.has(seq)) skipped.push(seq);
  return { base, last, outputs: v.outputs.length, below_base: base === null ? null : v.outputs.filter((s) => s < base).length, doubled: doubled.slice(0, 50), doubled_count: doubled.length, skipped, attaches: v.attaches.map((a) => ({ mode: a.mode, base: a.base })), resyncs: v.resyncs, closes: v.closes };
}

type UikillArm = { trial: number; marker: string; focus: { agent: string; session: string }; others: { agent: string; session: string }[]; settleMs?: number };
let uikill: Record<string, unknown> | null = null;
/** The arm the driver left on the probe Vite server for this load, if any. Asked over the HMR socket, which the dev CSP allows. */
function readArm(): Promise<UikillArm | null> {
  const hot = import.meta.hot;
  if (!hot) return Promise.resolve(null);
  return new Promise((resolve) => {
    hot.on("kairos:probe:arm", (arm: Partial<UikillArm>) => resolve(typeof arm.marker === "string" && arm.focus !== undefined ? arm as UikillArm : null));
    hot.send("kairos:probe:arm-request", {});
  });
}
type Watched = { agent: string; session: string; probe_at?: number; ready_at?: number; lease_at?: number };
async function measureUikill(arm: UikillArm): Promise<void> {
  const result: Record<string, unknown> = { trial: arm.trial, marker: arm.marker, time_origin: performance.timeOrigin, armed_at: now(), done: false };
  uikill = result;
  const watched: Watched[] = [arm.focus, ...arm.others].map((a) => ({ ...a }));
  const poll = (): void => {
    for (const w of watched) {
      const p = terminalProbe(w.session);
      if (p === undefined) continue;
      const at = now();
      w.probe_at ??= at;
      const state = p.read();
      if (state["ready"] === true) w.ready_at ??= at;
      if (state["leaseHeld"] === true) w.lease_at ??= at;
    }
  };
  const until = async (check: () => boolean, ms: number): Promise<boolean> => {
    const end = now() + ms;
    for (;;) {
      poll();
      if (check()) return true;
      if (now() > end) return false;
      await sleep(5);
    }
  };
  const focus = watched[0]!;
  const usable = await until(() => focus.ready_at !== undefined && focus.lease_at !== undefined, 30_000);
  if (!usable) {
    Object.assign(result, { done: true, error: "focused view never became ready with the lease", views: watched, opens: [...opens] });
    send({ kind: "uikill", result });
    return;
  }
  // The keystroke goes through the focused view's input element, one input event per character, as keys do.
  const t = terminalProbe(focus.session)!;
  const term = t.terminal as unknown as { onRender?: (cb: () => void) => { dispose(): void }; onWriteParsed?: (cb: () => void) => { dispose(): void }; buffer: { active: { viewportY: number; getLine(y: number): { translateToString(trim?: boolean): string } | undefined } }; rows: number };
  const shows = (): boolean => {
    const b = term.buffer.active;
    for (let row = 0; row < term.rows; row += 1) if (b.getLine(b.viewportY + row)?.translateToString(true).includes(arm.marker)) return true;
    return false;
  };
  // Rendered: xterm painted rows holding the marker (onRender). Parsed: the buffer holds it (onWriteParsed).
  // A locked screen can stop painting (rAF), so both are kept; only a rendered echo is SC6's measure.
  let echoAt: number | null = null;
  let parsedAt: number | null = null;
  const rendered = term.onRender?.(() => { if (echoAt === null && shows()) echoAt = now(); });
  const parsed = term.onWriteParsed?.(() => { if (parsedAt === null && shows()) parsedAt = now(); });
  result["typed_at"] = now();
  result["typed"] = keys(arm.marker, focus.session)["typed"];
  await until(() => echoAt !== null || (parsedAt !== null && now() - parsedAt > 2_000), 10_000);
  rendered?.dispose();
  parsed?.dispose();
  result["echo_at"] = echoAt;
  result["echo_parsed_at"] = parsedAt;
  result["visibility"] = document.visibilityState;
  result["has_focus"] = document.hasFocus();
  const focusedTile = document.querySelector<HTMLElement>(".sv-tile.focused")?.dataset["agent"] ?? null;
  result["focused_tile_agent"] = focusedTile;
  result["focus_state"] = (() => { const { grid: _grid, ...rest } = t.read(); return rest; })();
  // The other views attach progressively: keep watching them for a while after the echo.
  await until(() => watched.every((w) => w.ready_at !== undefined), arm.settleMs ?? 15_000);
  const connect = opens.find((o) => o["phase"] === "start");
  const connectAt = typeof connect?.["at"] === "number" ? connect["at"] : null;
  Object.assign(result, {
    done: true,
    connect_at: connectAt,
    usable_ms: echoAt !== null && connectAt !== null ? echoAt - connectAt : null,
    navigation_to_echo_ms: echoAt !== null ? echoAt - performance.timeOrigin : null,
    opens: [...opens],
    views: watched.map((w) => ({ ...w, ready_ms: w.ready_at !== undefined && connectAt !== null ? w.ready_at - connectAt : null })),
    lease_events: portLog.filter((m) => m["kind"] === "lease" || m["kind"] === "lease_error").map((m) => ({ kind: m["kind"], code: m["code"], view_id: m["view_id"] })),
    sent: { ...sentKinds },
  });
  send({ kind: "uikill", result: { ...result, opens: undefined } });
}
/** Per-view seq accounting, for the driver once the views have settled. */
function uikillReport(): Record<string, unknown> {
  return { ...(uikill ?? { armed: false }), seqs: [...viewSeqs].map(([view, v]) => ({ view, session: v.session, ...seqReport(v) })) };
}
void readArm().then((arm) => { if (arm !== null) void measureUikill(arm); });

/** What left the webview through ksp_send, by frame kind (tauri-entry.ts decodes it in probe builds). */
const sentKinds: Record<string, number> = {};
(globalThis as { __kairosSendTap?: (kind: string) => void }).__kairosSendTap = (kind) => { sentKinds[kind] = (sentKinds[kind] ?? 0) + 1; };

/** Types one input event per character, as separate keystrokes reach xterm (M15-C3's 1,000 keys). */
type TerminalProbe = { terminal: GridTerminal; read(): Record<string, unknown>; textarea?: () => HTMLTextAreaElement | null };

/** The view a terminal op drives: the session's own view when named, else the most recently mounted one. */
function terminalProbe(session?: string): TerminalProbe | undefined {
  const root = globalThis as { __kairosTerminalProbe?: TerminalProbe; __kairosTerminalProbes?: Map<string, TerminalProbe> };
  return session === undefined ? root.__kairosTerminalProbe : root.__kairosTerminalProbes?.get(session);
}

/** A named session's input element, else the first terminal's in the page (the single-view behavior). */
function inputArea(session?: string): HTMLTextAreaElement | null {
  if (session !== undefined) return terminalProbe(session)?.textarea?.() ?? null;
  return document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
}

function keys(text: string, session?: string): Record<string, unknown> {
  const area = inputArea(session);
  if (area === null) return { typed: 0 };
  area.focus();
  for (const ch of text) area.dispatchEvent(new InputEvent("input", { data: ch, inputType: "insertText", bubbles: true }));
  return { typed: [...text].length };
}

/** The live xterm's visible grid with the stream's applied seq (M15-C1). */
async function grid(session?: string): Promise<Record<string, unknown>> {
  const t = terminalProbe(session);
  if (t === undefined) return { grid: null };
  const { captureGrid } = await import("./probe-grid.js");
  const state = t.read();
  return { appliedSeq: state["appliedSeq"], ready: state["ready"], grid: captureGrid(t.terminal) };
}

/** A left click on a terminal cell, as a pointer would send it (xterm encodes it per the program's mouse mode). */
function mouse(col: number, row: number, session?: string): Record<string, unknown> {
  const t = terminalProbe(session);
  const screen = session === undefined ? document.querySelector<HTMLElement>(".xterm-screen") : inputArea(session)?.closest(".xterm")?.querySelector<HTMLElement>(".xterm-screen") ?? null;
  if (screen === null || t === undefined) return { clicked: false };
  const rect = screen.getBoundingClientRect();
  const x = rect.left + (col + 0.5) * (rect.width / t.terminal.cols);
  const y = rect.top + (row + 0.5) * (rect.height / t.terminal.rows);
  const init = { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 };
  screen.dispatchEvent(new MouseEvent("mousedown", { ...init, buttons: 1 }));
  screen.dispatchEvent(new MouseEvent("mouseup", { ...init, buttons: 0 }));
  return { clicked: true, x, y };
}

/** Types into the focused terminal the way a keyboard's text input does (xterm's insertText path). */
function type(text: string, session?: string): Record<string, unknown> {
  const area = inputArea(session);
  if (area === null) return { typed: false };
  area.focus();
  area.dispatchEvent(new InputEvent("input", { data: text, inputType: "insertText", bubbles: true }));
  return { typed: true, length: text.length };
}

document.addEventListener("securitypolicyviolation", (event) => {
  const v: Violation = {
    directive: event.effectiveDirective || event.violatedDirective,
    blocked: event.blockedURI,
    sample: event.sample,
    source: event.sourceFile,
    line: event.lineNumber,
    at: Date.now(),
  };
  violations.push(v);
  send({ kind: "csp", violation: v });
});

/** Sends one report: the HMR socket in dev, the probe_report command in a built probe app. */
function send(data: Record<string, unknown>): void {
  if (import.meta.hot) {
    import.meta.hot.send("kairos:probe:event", data);
    return;
  }
  show(data);
  void import("./bridge/probe-report.js")
    .then(({ probeReport }) => probeReport(JSON.stringify({ at: new Date().toISOString(), ...data })))
    .then(() => { reported = "probe_report ok"; render(); })
    .catch((error: unknown) => { reported = `probe_report unavailable: ${String(error)}`; render(); });
}

// On-window fallback for a built probe app until probe_report exists: a small
// panel a human reads off the window. Styles go through CSSOM (element.style),
// which CSP does not block, so the panel cannot add a violation of its own.
let panel: HTMLPreElement | null = null;
let reported = "probe_report pending";
let lastStep = "loaded";
let lastCells: { colored?: unknown[]; defaultColor?: unknown } | null = null;
function show(data: Record<string, unknown>): void {
  if (typeof data["step"] === "string") lastStep = data["step"];
  if (data["cells"] !== undefined) lastCells = data["cells"] as typeof lastCells;
  render();
}
function render(): void {
  if (panel === null) {
    panel = document.createElement("pre");
    panel.id = "kairos-probe";
    Object.assign(panel.style, { position: "fixed", right: "8px", bottom: "8px", zIndex: "99999", maxWidth: "46ch", maxHeight: "40vh", overflow: "auto", margin: "0", padding: "6px 8px", font: "11px/1.35 ui-monospace, monospace", background: "#111", color: "#eee", border: "1px solid #555", whiteSpace: "pre-wrap", pointerEvents: "none" });
    document.body.appendChild(panel);
  }
  const colored = (lastCells?.colored ?? []) as { text: string; color: string; background: string }[];
  panel.textContent = [
    "KAIROS PROBE",
    `CSP violations: ${violations.length}`,
    ...violations.slice(0, 5).map((v) => `  ${v.directive} ${v.blocked} ${v.sample}`.slice(0, 80)),
    `step: ${lastStep}`,
    `default color: ${String(lastCells?.defaultColor ?? "-")}`,
    `colored cells: ${colored.length}`,
    ...colored.slice(0, 6).map((c) => `  "${c.text}" ${c.color} on ${c.background}`.slice(0, 80)),
    reported,
  ].join("\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(find: () => T | null, ms: number): Promise<T | null> {
  const end = Date.now() + ms;
  for (;;) {
    const found = find();
    if (found !== null || Date.now() > end) return found;
    await sleep(250);
  }
}

/** Built probe app: open the first agent's terminal, then report at fixed points. */
async function autopilot(): Promise<void> {
  const row = await waitFor(() => document.querySelector<HTMLElement>(".agent-row"), 60_000);
  send({ kind: "autopilot", step: "agent-row", found: row !== null, report: report() });
  if (row === null) return;
  row.click();
  const output = await waitFor(() => [...document.querySelectorAll(".xterm-rows span")].some((span) => (span.textContent ?? "").trim() !== "") ? true : null, 30_000);
  send({ kind: "autopilot", step: "terminal-output", found: output !== null });
  for (const delay of [2_000, 10_000]) {
    await sleep(delay);
    send({ kind: "autopilot", step: `cells+${delay}ms`, cells: cells(), report: report() });
  }
}

/** Sidebar and pane text, so the driver can see what the window shows. */
function report(): Record<string, unknown> {
  const root = document.getElementById("root");
  const buttons = [...document.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
  return {
    url: location.href,
    violations,
    text: (root?.innerText ?? "").slice(0, 4_000),
    buttons,
    terminals: document.querySelectorAll(".xterm").length,
    channelKinds,
    visibility: document.visibilityState,
    hasFocus: document.hasFocus(),
    xtermStyleElements: document.querySelectorAll(".xterm style").length,
  };
}

function click(selector: string, text?: string): Record<string, unknown> {
  const candidates = [...document.querySelectorAll<HTMLElement>(selector)];
  const target = text === undefined ? candidates[0] : candidates.find((el) => el.textContent?.includes(text));
  if (target === undefined) return { clicked: false, candidates: candidates.length };
  target.click();
  return { clicked: true, tag: target.tagName, label: target.textContent?.trim().slice(0, 120) };
}

/** Terminal cells whose computed color differs from the row default: the rendered-color evidence. */
function cells(): Record<string, unknown> {
  const rows = document.querySelector<HTMLElement>(".xterm-rows");
  if (rows === null) return { rows: false };
  const base = getComputedStyle(rows);
  const colored: Record<string, string>[] = [];
  for (const span of rows.querySelectorAll<HTMLElement>("span")) {
    const text = span.textContent ?? "";
    if (text.trim() === "") continue;
    const style = getComputedStyle(span);
    if (style.color !== base.color || (style.backgroundColor !== "rgba(0, 0, 0, 0)" && style.backgroundColor !== base.backgroundColor)) {
      colored.push({ text: text.slice(0, 40), color: style.color, background: style.backgroundColor, className: span.className, styleAttr: span.getAttribute("style") ?? "" });
      if (colored.length >= 40) break;
    }
  }
  return {
    rows: true,
    defaultColor: base.color,
    defaultBackground: base.backgroundColor,
    rowText: [...rows.children].map((row) => (row as HTMLElement).innerText).filter((t) => t.trim() !== "").slice(0, 40),
    colored,
    violations,
  };
}

import.meta.hot?.on("kairos:probe:cmd", (cmd: Command) => {
  if (cmd.op === "grid") {
    void grid(cmd.session).then((result) => import.meta.hot?.send("kairos:probe:reply", { id: cmd.id, result }), (error: unknown) => import.meta.hot?.send("kairos:probe:reply", { id: cmd.id, result: { error: String(error) } }));
    return;
  }
  let result: Record<string, unknown>;
  try {
    if (cmd.op === "reload") {
      setTimeout(() => location.reload(), 200);
      result = { reloading: true, channelKinds };
    } else {
      result = cmd.op === "report" ? report() : cmd.op === "click" ? click(cmd.selector, cmd.text) : cmd.op === "type" ? type(cmd.text, cmd.session)
        : cmd.op === "terminal" ? (terminalProbe(cmd.session)?.read() ?? { probe: false })
        : cmd.op === "set" ? setValue(cmd.selector, cmd.value, cmd.within)
        : cmd.op === "keys" ? keys(cmd.text, cmd.session)
        : cmd.op === "sent" ? { sentKinds: { ...sentKinds } }
        : cmd.op === "mouse" ? mouse(cmd.col, cmd.row, cmd.session)
        : cmd.op === "fault" ? { views: (globalThis as { __kairosFaults?: Record<string, () => number> }).__kairosFaults?.[cmd.kind]?.() ?? 0 }
        : cmd.op === "uikill" ? uikillReport()
        : cmd.op === "query" ? { items: [...document.querySelectorAll<HTMLElement>(cmd.selector)].slice(0, 50).map((el) => ({ className: el.className, data: { ...el.dataset } })) }
        : cmd.op === "portlog" ? (() => { const log = portLog; portLog = []; return { log }; })() : cells();
    }
  } catch (error) {
    result = { error: (error as Error).message };
  }
  import.meta.hot?.send("kairos:probe:reply", { id: cmd.id, result });
});
send({ kind: "loaded", hmr: import.meta.hot !== undefined });
if (!import.meta.hot) void autopilot();
