// The sandboxed mockup page (KAI-119, docs/modules/m19-canvas.md): /canvas/frame/<token>/index.html,
// served by the loopback browser server and by the remote gateway at the same path. The mockup
// runs in an opaque origin twice over: the embedding <iframe sandbox="allow-scripts"> and the
// response's CSP `sandbox allow-scripts`, so it never shares an origin with the shell page, the
// gateway's PWA, or the app webview. It reaches nothing: connect-src 'none', no forms, no base.
// The editor talks to its host with postMessage only (canvas-editor.js, transport "postMessage").
import { CANVAS_EDITOR_JS } from "@kairos/domain/canvas-editor";

/** The frame response's CSP, exactly as the KAI-119 contract states it. */
export const FRAME_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";

export const FRAME_PATH = /^\/canvas\/frame\/([A-Za-z0-9_-]{43})\/index\.html$/;

export type HttpAnswer = { status: number; headers: Record<string, string>; body: string | Buffer };

/**
 * The transport adapter and the editor, first in <head>. Both tags carry data-ecc-ui-canvas, so
 * the editor's export drops them. `</script` cannot occur in either; it is escaped regardless.
 */
const PRELUDE = (() => {
  const transport = 'window.__kairosCanvasTransport="postMessage";window.__kairosCanvasToParent=function(m){window.parent.postMessage(m,"*")};';
  const safe = (js: string) => js.replace(/<\/(script)/gi, "<\\/$1");
  return `<script data-ecc-ui-canvas="transport">${safe(transport)}</script><script data-ecc-ui-canvas="editor">${safe(CANVAS_EDITOR_JS)}</script>`;
})();

/** Inserts the prelude after <head ...>, else after <html ...>, else after a leading doctype, else at the top (preview_canvas.rs with_editor). */
export function frameHtml(html: string): string {
  const lower = html.toLowerCase();
  const after = (tag: string): number | null => {
    const start = lower.indexOf(tag);
    if (start < 0) return null;
    const end = lower.indexOf(">", start);
    return end < 0 ? null : end + 1;
  };
  let at = after("<head") ?? after("<html");
  if (at === null) at = lower.trimStart().startsWith("<!doctype") ? (lower.indexOf(">") + 1 || 0) : 0;
  return html.slice(0, at) + PRELUDE + html.slice(at);
}

export function frameHeaders(): Record<string, string> {
  return {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Security-Policy": FRAME_CSP,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

export function notFoundAnswer(text = "This canvas link is not valid or has expired. Open the canvas again from Kairos."): HttpAnswer {
  return { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'" }, body: text };
}
