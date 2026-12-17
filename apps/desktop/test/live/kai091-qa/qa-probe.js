// KAI-091 QA probe (lane 8): generic UI operations for the real-app QA run.
// vite.qa.config.mjs injects this module into index.html in the dev server
// only; it never reaches a production bundle (the renderer build does not use
// that config). It answers run.mjs over Vite's HMR socket
// (kairos:qa:cmd -> kairos:qa:reply) and finds controls by visible text,
// aria-label, title, placeholder, and role, not by lane-private class names,
// so the same flows keep working while the KAI-091 lanes reshape the DOM.
// The app's CSP allows only same-origin scripts, so there is no eval here:
// every operation is a fixed function.

const CLICKABLE = "button, [role=button], [role=tab], [role=menuitem], [role=treeitem], [role=option], [role=row], a, summary, .dv-tab, [data-command], [data-panel-id], [data-path]";

const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();

function visible(el) {
  if (!(el instanceof Element)) return false;
  const rects = el.getClientRects();
  if (rects.length === 0) return false;
  const style = getComputedStyle(el);
  return style.visibility !== "hidden" && style.display !== "none";
}

/** The accessible-ish names an element answers to: text, aria-label, title, placeholder, name, value. */
function names(el) {
  return [
    norm(el.textContent),
    el.getAttribute("aria-label") ?? "",
    el.getAttribute("title") ?? "",
    el.getAttribute("placeholder") ?? "",
    el.getAttribute("name") ?? "",
    el.getAttribute("data-command") ?? "",
    el.getAttribute("data-path") ?? "",
    labelFor(el),
  ].filter(Boolean);
}

function labelFor(el) {
  if (el.id) {
    const label = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
    if (label) return norm(label.textContent);
  }
  const wrap = el.closest("label");
  return wrap ? norm(wrap.textContent) : "";
}

/** match: {text} (case-insensitive substring), {re} (regex source, "i" flag), {exact}. */
function matches(el, m) {
  if (m.text === undefined && m.re === undefined && m.exact === undefined) return true;
  const all = names(el);
  if (m.exact !== undefined) return all.some((n) => n.toLowerCase() === m.exact.toLowerCase());
  if (m.re !== undefined) {
    const re = new RegExp(m.re, "i");
    return all.some((n) => re.test(n));
  }
  const want = m.text.toLowerCase();
  return all.some((n) => n.toLowerCase().includes(want));
}

/** Containers whose text includes `within` (the smallest ones), or the document. */
function scopes(within) {
  if (within === undefined) return [document];
  const want = within.toLowerCase();
  const hits = [...document.querySelectorAll("body *")].filter((el) => visible(el) && norm(el.textContent).toLowerCase().includes(want));
  // Keep the outermost element that still is a "card": stop at elements whose parent holds other cards' text too.
  const smallest = hits.filter((el) => ![...el.children].some((c) => hits.includes(c)));
  return smallest.map((el) => {
    let card = el;
    for (let up = el.parentElement, i = 0; up && i < 6; up = up.parentElement, i += 1) {
      if (up.querySelectorAll(CLICKABLE).length > 0 && norm(up.textContent).length < 1_500) card = up;
      if (up.matches("[data-task-id], .task, .task-card, [role=listitem], li, article, section")) { card = up; break; }
    }
    return card;
  });
}

function find(cmd, defaultSelector = CLICKABLE) {
  const selector = cmd.selector ?? defaultSelector;
  const seen = new Set();
  const found = [];
  for (const scope of scopes(cmd.within)) {
    for (const el of scope.querySelectorAll(selector)) {
      if (seen.has(el) || !visible(el) || !matches(el, cmd)) continue;
      seen.add(el);
      found.push(el);
    }
  }
  // Innermost and shortest label first: "Create" before "Create task and agent".
  found.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length);
  return found;
}

function describe(el) {
  return {
    tag: el.tagName.toLowerCase(),
    text: norm(el.textContent).slice(0, 120),
    aria: el.getAttribute("aria-label"),
    title: el.getAttribute("title"),
    cls: typeof el.className === "string" ? el.className.slice(0, 120) : "",
    role: el.getAttribute("role"),
  };
}

function pointerSequence(el, { double = false, context = false } = {}) {
  el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  const r = el.getBoundingClientRect();
  const base = { bubbles: true, cancelable: true, composed: true, clientX: r.left + Math.min(r.width / 2, 40), clientY: r.top + r.height / 2, button: context ? 2 : 0, view: window };
  const P = window.PointerEvent ?? MouseEvent;
  el.dispatchEvent(new P("pointerdown", { ...base, buttons: context ? 2 : 1, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mousedown", { ...base, buttons: context ? 2 : 1 }));
  if (el instanceof HTMLElement && typeof el.focus === "function") el.focus({ preventScroll: true });
  el.dispatchEvent(new P("pointerup", { ...base, buttons: 0, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  el.dispatchEvent(new MouseEvent("mouseup", { ...base, buttons: 0 }));
  if (context) {
    el.dispatchEvent(new MouseEvent("contextmenu", { ...base, buttons: 0 }));
    return;
  }
  el.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0, detail: 1 }));
  if (double) {
    el.dispatchEvent(new MouseEvent("click", { ...base, buttons: 0, detail: 2 }));
    el.dispatchEvent(new MouseEvent("dblclick", { ...base, buttons: 0, detail: 2 }));
  }
}

function click(cmd) {
  const found = find(cmd);
  const el = found[cmd.index ?? 0];
  if (el === undefined) return { clicked: false, candidates: found.length };
  pointerSequence(el, { double: cmd.double === true, context: cmd.context === true });
  return { clicked: true, ...describe(el), candidates: found.length };
}

function setNative(el, value) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

/** Fills an input, textarea, select (by option value or label), or contenteditable. */
function fill(cmd) {
  const found = find(cmd, "input, textarea, select, [contenteditable=true], [contenteditable=''], [role=textbox], [role=combobox]");
  const el = found[cmd.index ?? 0];
  if (el === undefined) return { filled: false, candidates: found.length };
  el.focus?.();
  if (el instanceof HTMLSelectElement) {
    const want = String(cmd.value).toLowerCase();
    const option = [...el.options].find((o) => o.value.toLowerCase() === want) ?? [...el.options].find((o) => norm(o.textContent).toLowerCase() === want) ?? [...el.options].find((o) => norm(o.textContent).toLowerCase().includes(want));
    if (option === undefined) return { filled: false, reason: "no such option", options: [...el.options].map((o) => o.value) };
    setNative(el, option.value);
    return { filled: true, value: el.value, ...describe(el) };
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    setNative(el, cmd.value);
    return { filled: true, value: el.value, ...describe(el) };
  }
  // contenteditable: replace the content the way typing over a selection does.
  const sel = getSelection();
  const range = document.createRange();
  range.selectNodeContents(el);
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand("insertText", false, cmd.value);
  return { filled: true, value: norm(el.textContent).slice(0, 200), ...describe(el) };
}

/** Dispatches a key chord at the focused element (or `selector`), as a keyboard would. */
function key(cmd) {
  const target = cmd.selector ? find(cmd, cmd.selector)[0] : (document.activeElement ?? document.body);
  if (target === undefined || target === null) return { sent: false };
  const init = { key: cmd.key, code: cmd.code ?? (cmd.key.length === 1 ? `Key${cmd.key.toUpperCase()}` : cmd.key), bubbles: true, cancelable: true, composed: true, metaKey: !!cmd.meta, ctrlKey: !!cmd.ctrl, shiftKey: !!cmd.shift, altKey: !!cmd.alt };
  const down = target.dispatchEvent(new KeyboardEvent("keydown", init));
  target.dispatchEvent(new KeyboardEvent("keyup", init));
  return { sent: true, defaultPrevented: !down, target: describe(target) };
}

/** The visible CodeMirror editors and their text (lines CodeMirror rendered). */
function editors() {
  return [...document.querySelectorAll(".cm-editor")].filter(visible).map((ed) => {
    const content = ed.querySelector(".cm-content");
    const lines = content ? [...content.querySelectorAll(".cm-line")].map((l) => l.textContent ?? "") : [];
    return { text: lines.join("\n"), lines: lines.length, readOnly: content?.getAttribute("contenteditable") !== "true", focused: ed.classList.contains("cm-focused") };
  });
}

/** Types at the end of the first visible editor through the browser's text input path (CodeMirror reads it from the DOM). */
function editorType(cmd) {
  const ed = [...document.querySelectorAll(".cm-editor")].filter(visible)[cmd.index ?? 0];
  const content = ed?.querySelector(".cm-content");
  if (!content) return { typed: false, reason: "no visible editor" };
  content.focus();
  // CodeMirror keeps its own selection: move it with its document-end key binding (Mod-ArrowDown
  // on macOS), which a DOM range alone does not update.
  const end = { key: "ArrowDown", code: "ArrowDown", metaKey: true, bubbles: true, cancelable: true, composed: true };
  content.dispatchEvent(new KeyboardEvent("keydown", end));
  content.dispatchEvent(new KeyboardEvent("keyup", end));
  if (cmd.caretOnly) return { typed: false, moved: true };
  const lines = content.querySelectorAll(".cm-line");
  const last = lines[lines.length - 1] ?? content;
  const range = document.createRange();
  range.selectNodeContents(last);
  range.collapse(false);
  const sel = getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.dispatchEvent(new Event("selectionchange"));
  let ok = true;
  for (const part of String(cmd.text).split(/(\n)/)) {
    if (part === "") continue;
    ok = (part === "\n" ? document.execCommand("insertParagraph") || document.execCommand("insertLineBreak") : document.execCommand("insertText", false, part)) && ok;
  }
  return { typed: true, execCommand: ok };
}

function snapshot(cmd) {
  const root = document.getElementById("root");
  const pick = (sel) => [...document.querySelectorAll(sel)].filter(visible);
  let storage = {};
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      storage[k] = (localStorage.getItem(k) ?? "").slice(0, cmd.storageChars ?? 300);
    }
  } catch (error) { storage = { error: String(error) }; }
  return {
    url: location.href,
    title: document.title,
    visibility: document.visibilityState,
    hasFocus: document.hasFocus(),
    text: norm(root?.innerText).slice(0, cmd.chars ?? 8_000),
    buttons: pick("button, [role=button]").map((b) => norm(b.textContent) || b.getAttribute("aria-label") || b.getAttribute("title") || "").slice(0, 200),
    inputs: pick("input, textarea, select").map((el) => ({ tag: el.tagName.toLowerCase(), type: el.getAttribute("type"), aria: el.getAttribute("aria-label"), placeholder: el.getAttribute("placeholder"), value: String(el.value ?? "").slice(0, 80), options: el instanceof HTMLSelectElement ? [...el.options].map((o) => o.value) : undefined })).slice(0, 60),
    tabs: pick(".dv-tab, [role=tab]").map((t) => ({ text: norm(t.textContent).slice(0, 80), active: t.classList.contains("dv-active-tab") || t.getAttribute("aria-selected") === "true" })),
    dockview: document.querySelectorAll(".dv-dockview, .dockview-theme-dark, .dockview-theme-light, [class*='dockview-theme']").length,
    headings: pick("h1, h2, h3").map((h) => norm(h.textContent).slice(0, 80)).slice(0, 40),
    editors: editors(),
    terminals: document.querySelectorAll(".xterm").length,
    storage,
  };
}

function count(cmd) {
  return { count: find(cmd, cmd.selector ?? "*").length };
}

/** Text of the smallest visible element(s) matching `selector` (or all of #root). */
function text(cmd) {
  const els = cmd.selector ? find(cmd, cmd.selector) : [document.getElementById("root")];
  return { texts: els.slice(0, 20).map((el) => norm(el?.innerText ?? el?.textContent).slice(0, cmd.chars ?? 4_000)) };
}

/** Rendered-Markdown evidence: real heading/list/code elements inside an element containing `marker`. */
function markdown(cmd) {
  const holders = [...document.querySelectorAll("body *")].filter((el) => visible(el) && el.children.length > 0 && norm(el.textContent).includes(cmd.marker));
  const holder = holders.sort((a, b) => norm(a.textContent).length - norm(b.textContent).length).find((el) => el.querySelector("h1, h2, h3, ul, ol, pre, code, table"));
  if (!holder) return { found: holders.length > 0, rendered: false };
  const headings = [...holder.querySelectorAll("h1, h2, h3")].map((h) => norm(h.textContent));
  return { found: true, rendered: true, headings, lists: holder.querySelectorAll("ul, ol").length, code: holder.querySelectorAll("pre, code").length, rawHashes: /(^|\s)#{1,3} /.test(holder.innerText), editors: holder.querySelectorAll(".cm-editor").length };
}

/** Text of the visible xterm(s) and the active Dockview tab titles: what the user sees, whichever view the dev probe tracks. */
function visibleTerminals() {
  return {
    terminals: [...document.querySelectorAll(".xterm")].filter(visible).map((x) => [...x.querySelectorAll(".xterm-rows > div")].map((r) => (r.textContent ?? "").replace(/\u00a0/g, " ").trimEnd()).filter((l) => l !== "")),
    activeTabs: [...document.querySelectorAll(".dv-tab.dv-active-tab, [role=tab][aria-selected=true]")].filter(visible).map((t) => norm(t.textContent)),
  };
}

/** KAI-174: the first match's box in CSS pixels (drop coordinates) and what a hit test there finds. */
function rect(cmd) {
  const el = find(cmd, cmd.selector ?? "*")[cmd.index ?? 0];
  if (el === undefined) return { found: false };
  el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { found: true, x: r.left, y: r.top, width: r.width, height: r.height, ...describe(el), hit: hit ? describe(hit) : null };
}

/** KAI-174: what a file drag shows now: the drag flag, the highlighted zone, and the overlay. */
function dropState() {
  const overlay = document.querySelector(".file-drop-overlay");
  const box = overlay?.getBoundingClientRect();
  return {
    fileDrag: document.querySelector("[data-file-drag]") !== null,
    over: [...document.querySelectorAll("[data-drop-over]")].map(describe),
    overlay: overlay && visible(overlay) ? { label: norm(overlay.textContent), x: box.left, y: box.top, width: box.width, height: box.height } : null,
  };
}

/** KAI-174: the values of matching fields (input, textarea). */
function values(cmd) {
  return { values: find(cmd, cmd.selector ?? "input, textarea").map((el) => ({ value: String(el.value ?? ""), focused: document.activeElement === el, ...describe(el) })) };
}

/** KAI-174: visible images and whether they decoded. */
function images(cmd) {
  return { images: find(cmd, cmd.selector ?? "img").map((img) => ({ src: String(img.currentSrc || img.src).slice(0, 40), complete: img.complete, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight })) };
}

/** KAI-174: one Tauri command, as the renderer's bridge calls it; byte answers report their length. */
async function invoke(cmd) {
  const internals = globalThis.__TAURI_INTERNALS__;
  if (internals === undefined) return { ok: false, error: "no Tauri internals" };
  try {
    const value = await internals.invoke(cmd.command, cmd.args ?? {});
    return { ok: true, value: value instanceof ArrayBuffer ? { bytes: value.byteLength } : value };
  } catch (error) {
    return { ok: false, error: typeof error === "object" && error !== null ? error : String(error) };
  }
}

const OPS = { visibleTerminals, snapshot, click, fill, key, editors: () => ({ editors: editors() }), editorType, count, text, markdown, rect, dropState, values, images, invoke };

/** KAI-174: says what this window is. Without it the window passes for a second Kairos, and gets closed mid-run. */
function labelWindow() {
  const label = document.createElement("div");
  label.textContent = "Automated Kairos test. Please leave this window open; it closes by itself.";
  label.setAttribute("aria-hidden", "true");
  // Never in the way of a click or a hit test.
  Object.assign(label.style, { position: "fixed", top: "0", left: "50%", transform: "translateX(-50%)", zIndex: "2147483647", pointerEvents: "none", padding: "6px 16px", borderRadius: "0 0 8px 8px", background: "#b45309", color: "#fff", font: "600 13px system-ui" });
  document.body.append(label);
}
if (document.body) labelWindow();
else addEventListener("DOMContentLoaded", labelWindow);

if (import.meta.hot) {
  import.meta.hot.on("kairos:qa:cmd", (cmd) => {
    const failed = (error) => ({ error: String(error?.stack ?? error) });
    let result;
    try {
      const op = OPS[cmd.op];
      result = op ? op(cmd) : { error: `unknown op ${cmd.op}` };
    } catch (error) {
      result = failed(error);
    }
    // Ops answer at once except invoke (KAI-174), which awaits the command.
    void Promise.resolve(result).then((value) => value, failed).then((value) => import.meta.hot.send("kairos:qa:reply", { id: cmd.id, result: value }));
  });
  import.meta.hot.send("kairos:qa:loaded", { at: Date.now() });
}
