// xterm's DOM renderer sizes rows and colors cells through <style> elements
// it creates and fills at run time. The gateway's CSP (strategy 6.4,
// `default-src 'self'`, no 'unsafe-inline') refuses to apply those, so rows
// collapse onto each other. The desktop allows inline styles in its Tauri CSP
// for this reason; the phone keeps the strict CSP and instead copies each
// such element's text into a constructable stylesheet, which CSP does not
// govern (it is CSSOM, not inline markup). Scripts stay 'self' either way.
//
// The mirror follows every later change, because xterm rewrites the text on
// font size, resize, and theme changes.

type StyleRoot = { adoptedStyleSheets: CSSStyleSheet[] };

export function mirrorInlineStyles(container: HTMLElement, root: StyleRoot = document): () => void {
  if (typeof CSSStyleSheet === "undefined" || !("replaceSync" in CSSStyleSheet.prototype)) return () => {};
  const sheets = new Map<HTMLStyleElement, CSSStyleSheet>();
  const sync = (element: HTMLStyleElement) => {
    let sheet = sheets.get(element);
    if (sheet === undefined) {
      sheet = new CSSStyleSheet();
      sheets.set(element, sheet);
      root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
    }
    try { sheet.replaceSync(element.textContent ?? ""); } catch { /* A rule the engine rejects is skipped, as in a <style>. */ }
  };
  const scan = () => {
    for (const element of container.querySelectorAll("style")) sync(element);
    for (const [element, sheet] of sheets) {
      if (!element.isConnected) {
        sheets.delete(element);
        root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => s !== sheet);
      }
    }
  };
  const observer = new MutationObserver(scan);
  observer.observe(container, { childList: true, subtree: true, characterData: true });
  scan();
  return () => {
    observer.disconnect();
    const owned = new Set(sheets.values());
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((s) => !owned.has(s));
    sheets.clear();
  };
}
