// KAI-353: `?canvas=1` gives the demo one open canvas and a stand-in for the native preview surface
// (src-tauri/src/preview_canvas.rs). Like the real one it is a single surface above the whole page,
// whatever any z-index says, and it moves or hides only for the page it shows.
const KEY = "0123456789ab";
const HTML = `<!doctype html><title>Login</title><body style="margin:0;background:#c2410c;color:#fff;font:600 28px sans-serif"><p style="padding:24px">Native preview</p></body>`;
const NOW = "2026-12-28T12:00:00.000Z";

export function withDemoCanvas(bridge, taskId) {
  const session = {
    key: KEY, file: "/w/login.html", task_id: taskId, task_key: "DEMO-1", title: "Login", viewport: "mobile", status: "open", ended_by: null,
    created_at: NOW, updated_at: NOW, revision: 1, chat: [], pending: [], agent_name: "Codex", activity: null, library: null, presence: "listening", draft_revision: 0,
  };
  const artifact = { sha256: "a".repeat(64), size: HTML.length, mtime_ms: 1 };
  const answers = {
    "canvas.list": async () => ({ sessions: [{ ...session, pending: 0, viewer: "visible" }] }),
    "canvas.get": async () => ({ session }),
    "canvas.read": async () => ({ data_base64: btoa(HTML), offset: 0, length: HTML.length, ...artifact }),
    "canvas.watch": async (body) => { await new Promise((done) => setTimeout(done, body.wait_ms)); return { changed: false, session, artifact }; },
    "canvas.draft.get": async () => ({ draft: null }),
    // Remote access is off, so its pill shows and opens the sheet.
    "remote.status": async () => ({ enabled: false, phase: "off", url: null, https_port: 8443, owner_only: true, keep_awake: false, ack_ct_notice: false, owner_login: null, checks: [], active_connections: 0, checked_at: NOW }),
    "device.list": async () => ({ devices: [], offers: [] }),
    "canvas.draft.put": async (body) => ({ draft: { ...body, revision: 1 } }),
  };
  const frame = document.createElement("iframe");
  frame.id = "native-preview";
  frame.sandbox = "";
  frame.style.cssText = "position:fixed;border:0;z-index:2147483647;visibility:hidden";
  const calls = [];
  let shown = null;
  const put = (b, visible) => Object.assign(frame.style, { left: `${b.x}px`, top: `${b.y}px`, width: `${b.width}px`, height: `${b.height}px`, visibility: visible ? "visible" : "hidden" });
  const preview = {
    show: async (key, html, bounds, onMessage) => {
      calls.push(["show", key]);
      if (!frame.isConnected) document.body.append(frame);
      shown = key;
      frame.srcdoc = html;
      put(bounds, true);
      setTimeout(() => onMessage({ type: "uc:ready" }), 20);
    },
    place: async (bounds, visible, key) => {
      if (key !== undefined && key !== shown) return;
      calls.push(["place", key, visible]);
      put(bounds, visible);
    },
    send: async (key, message) => { if (key !== shown) throw new Error("that canvas is not on screen"); calls.push(["send", key, message.type]); },
    hide: async (key) => { if (key !== shown) return; calls.push(["hide", key]); shown = null; frame.style.visibility = "hidden"; },
  };
  const { call } = bridge.ksp;
  bridge.ksp.call = (type, body) => (answers[type] ?? ((b) => call(type, b)))(body);
  return { preview, calls };
}
