// KAI-174: what the Design view of a dropped HTML file shows and saves. The canvas editor hands
// back the live page, so if the page's scripts ran, whatever they had built would be written into
// the user's file. Design therefore shows the page with its scripts and event-handler attributes
// paused (moved to data attributes), and saving puts them back: the file gets the design edits and
// nothing else. The text around <html>, <head> and <body> that HTML parsing moves or drops is put
// back as the file had it, so an edit stays a small change.

const PAUSED = "data-kairos-paused";
const PAUSED_TYPE = "text/x-kairos-paused";
const PAUSED_HANDLER = "data-kairos-paused-";

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");

/** The page with its scripts and on* handlers paused. */
export function pausePage(source: string): string {
  const doc = parse(source);
  for (const script of doc.querySelectorAll("script")) {
    // "=" marks a type that was there, so a missing one is told apart from an empty one.
    const type = script.getAttribute("type");
    script.setAttribute(PAUSED, type === null ? "" : `=${type}`);
    script.setAttribute("type", PAUSED_TYPE);
  }
  for (const el of doc.querySelectorAll("*")) {
    for (const { name, value } of [...el.attributes]) {
      if (!/^on/i.test(name)) continue;
      el.setAttribute(`${PAUSED_HANDLER}${name}`, value);
      el.removeAttribute(name);
    }
  }
  return `${leadOf(source)}${doc.documentElement.outerHTML}`;
}

/** The doctype, comments and spacing before the page's first element. */
function leadOf(source: string): string {
  return /^(?:\s|<!--[\s\S]*?-->|<!doctype[^>]*>)*/i.exec(source)![0];
}

/** The file's new text: the editor's exported page with everything pausePage and the editor added undone. */
export function savedPage(exported: string, source: string): string {
  const doc = parse(exported);
  const before = parse(source);
  doc.querySelector('script[src="/__kairos/editor.js"]')?.remove();
  for (const script of doc.querySelectorAll(`script[${PAUSED}]`)) {
    const type = script.getAttribute(PAUSED)!;
    script.removeAttribute(PAUSED);
    if (type === "") script.removeAttribute("type");
    else script.setAttribute("type", type.slice(1));
  }
  for (const el of doc.querySelectorAll("*")) {
    for (const { name, value } of [...el.attributes]) {
      if (!name.startsWith(PAUSED_HANDLER)) continue;
      el.setAttribute(name.slice(PAUSED_HANDLER.length), value);
      el.removeAttribute(name);
    }
  }
  // The editor writes form state into attributes, and leaves an empty style on <html>.
  if (before.querySelector('input[value=""]') === null) for (const input of doc.querySelectorAll('input[value=""]')) input.removeAttribute("value");
  if (doc.documentElement.getAttribute("style") === "" && !before.documentElement.hasAttribute("style")) doc.documentElement.removeAttribute("style");

  const gap = /<html\b[^>]*>(\s+)<head\b/i.exec(source)?.[1] ?? "";
  const tail = /(\s*)<\/body\s*>(\s*)<\/html\s*>(\s*)$/i.exec(source);
  const last = doc.body.lastChild;
  if (last !== null && last.nodeType === 3) last.nodeValue = (last.nodeValue ?? "").replace(/\s+$/, "");
  let html = doc.documentElement.outerHTML;
  if (gap !== "") html = html.replace(/^(<html\b(?:"[^"]*"|[^">])*>)<head\b/i, (_all, open: string) => `${open}${gap}<head`);
  if (tail !== null) html = html.replace(/<\/body><\/html>$/, () => `${tail[1]}</body>${tail[2]}</html>${tail[3]}`);
  else html += "\n";
  return `${leadOf(source)}${html}`;
}
