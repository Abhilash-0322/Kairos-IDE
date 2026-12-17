// Focus reports in the real-xterm mouse check (KAI-082 mismatch M1).
//
// WebKit (WKWebView, the Tauri shell's engine) dispatches the textarea focus
// event when a synthetic mousedown focuses xterm, even when the page has no
// focus; Chromium (Electron 45) does not. A stream that enabled focus
// reporting (DECSET 1004, as vim does) therefore sends ESC [ I before the
// click's SGR report on WebKit only. KAI-075 approved this narrow refinement
// on 2026-11-24: strip at most one leading focus report, and only when the
// stream enabled DECSET 1004; what follows must still be an SGR report, and
// the reference and restored bytes must still be equal.
const ESC = "\x1b";
const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const SGR_MOUSE = "\x1b[<";
// CSI ? <params> h|l, the private mode set and reset sequences.
const PRIVATE_MODE = new RegExp(`${ESC}\\[\\?([\\d;]*)([hl])`, "g");

function latin1(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return out;
}

/** Whether DECSET 1004 is on after these stream events (the last set or reset wins). */
export function focusReportingEnabled(events) {
  let text = "";
  for (const e of events) if (e.kind === "output") text += latin1(e.bytes);
  let on = false;
  for (const m of text.matchAll(PRIVATE_MODE)) {
    if (m[1].split(";").includes("1004")) on = m[2] === "h";
  }
  return on;
}

/** Drops one leading ESC [ I or ESC [ O, only when focus reporting is on. */
export function withoutLeadingFocusReport(report, focusEnabled) {
  if (!focusEnabled) return report;
  return report.startsWith(FOCUS_IN) || report.startsWith(FOCUS_OUT) ? report.slice(FOCUS_IN.length) : report;
}

/** The mouse check: restored bytes equal the reference's, and the report is SGR. */
export function mouseReportOk(expected, actual, focusEnabled) {
  return expected === actual && withoutLeadingFocusReport(expected, focusEnabled).startsWith(SGR_MOUSE);
}
