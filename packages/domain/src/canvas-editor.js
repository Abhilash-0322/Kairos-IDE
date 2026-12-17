// The in-page editor injected into an M19 canvas mockup (KAI-116,
// docs/modules/m19-canvas.md section 6). Served as /__kairos/editor.js on the
// preview://localhost origin by preview_canvas.rs (which include_str!s this
// file), and inlined first in <head> of kairosd's sandboxed frame page
// (/canvas/frame/<token>/index.html, KAI-119) through canvas-editor.generated.ts.
//
// Ported from Focus Queue's UICanvasEditorScript.swift, which adapts ECC's
// scripts/lib/ui-canvas/editor.js (MIT, as Focus Queue's copy records).
// Editing conventions follow
// VisBug and Onlook, as in ECC. KAI-144 adds containment selection, persistent
// logical groups, and live affine transforms. The message bridge below: the shell drives the editor through
// window.__eccUiCanvasHandle(msg), which the Tauri core evaluates with a JSON
// literal from a fixed list of uc: message types.
'use strict';
(() => {
  if (window.__eccUiCanvasEditor) return;
  window.__eccUiCanvasEditor = true;

  // Kairos (KAI-116): the preview webview has no IPC at all (M13 section 9.4),
  // so the editor posts each message to its own origin. The Tauri core relays
  // a POST to /__kairos/editor to the workbench only while this page is the
  // canvas on screen (`page` names it), and `seq` lets the workbench drop a
  // message that overtook a newer one. Tauri exposes no WebKit content world,
  // so the mockup's own scripts share this page (docs/modules/m19-canvas.md
  // section 6 records what that allows).
  //
  // KAI-119: in kairosd's frame page (an opaque-origin sandbox="allow-scripts"
  // iframe in the browser shell, the desktop panel, or the phone) the page
  // sets window.__kairosCanvasTransport = "postMessage" before this script,
  // with window.__kairosCanvasToParent, its one-line adapter that posts
  // { source: "kairos-canvas", msg } to the parent window. The editor itself
  // calls no cross-window API, so the copy served in the preview webview stays
  // IPC-free. It accepts { source: "kairos-canvas-host", msg } from its parent
  // only; the host checks event.source === frame.contentWindow. `page` is
  // "frame" there, so a message never echoes the token in the frame's path.
  var seq = 0;
  var viaParent = window.__kairosCanvasTransport === 'postMessage' && typeof window.__kairosCanvasToParent === 'function' && window.parent && window.parent !== window;
  var toParent = viaParent ? window.__kairosCanvasToParent : null;
  var post = function (msg) {
    msg.seq = ++seq;
    if (toParent) {
      msg.page = 'frame';
      try { toParent({ source: 'kairos-canvas', msg: msg }); } catch { /* the host went away */ }
      return;
    }
    msg.page = location.pathname;
    try {
      fetch('/__kairos/editor', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(msg) }).catch(function () {});
    } catch { /* the page is unloading */ }
  };

  // ---- state -------------------------------------------------------------
  var mode = 'edit';
  var originalTouchAction = document.documentElement.style.touchAction;
  // Phone hosts opt in; desktop mouse/marquee behavior is unchanged. Screen
  // coordinates stay stable while the host scales or pans this opaque frame.
  var viewNavigation = false, viewScale = 1;
  var touchPoints = new Map(), touchScroll = null, viewPinch = null, touchBlocked = false, suppressTouchClick = false;
  var selected = null;
  var selection = [];
  var hovered = null;
  var editing = null;
  var edits = [];
  var redoStack = [];
  var editSeq = 0;
  var gesture = null;
  var batching = 0;
  var animationsPaused = false;
  var ACCENT = '#22c55e';

  var RESET_VALUES = {
    'background-color': 'transparent', 'background-image': 'none', 'color': 'inherit',
    'border': 'none', 'border-radius': '0', 'box-shadow': 'none', 'padding': '0',
    'margin': '0', 'gap': '0', 'font-size': 'inherit', 'font-weight': 'normal',
    'line-height': 'normal', 'opacity': '1', 'text-align': 'start', 'outline': 'none'
  };
  var NON_TEXT_TAGS = { IMG: 1, VIDEO: 1, AUDIO: 1, SVG: 1, CANVAS: 1, IFRAME: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, HR: 1, BR: 1, PICTURE: 1, SOURCE: 1, OBJECT: 1, EMBED: 1 };

  // ---- overlay host --------------------------------------------------------
  var host = document.createElement('div');
  host.setAttribute('data-ecc-ui-canvas', 'overlay');
  host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;pointer-events:none';
  var root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '' +
    '<style>' +
    ':host{all:initial}' +
    '.hover{position:fixed;pointer-events:none;display:none;border:1px dashed ' + ACCENT + ';border-radius:3px;box-sizing:border-box}' +
    '.sel{position:fixed;pointer-events:none;display:none;outline:2px solid ' + ACCENT + ';outline-offset:-1px;border-radius:3px;box-sizing:border-box}' +
    '.sel.editing{outline-style:dashed}' +
    '.sel.dragging{opacity:.35}' +
    '.handle{position:absolute;width:10px;height:10px;margin:-5px;background:#fff;border:1.5px solid ' + ACCENT + ';border-radius:2.5px;box-sizing:border-box;pointer-events:auto;box-shadow:0 1px 3px rgba(0,0,0,.35)}' +
    '.sel.editing .handle,.sel.dragging .handle{display:none}' +
    '.handle[data-dir="n"]{top:0;left:50%;cursor:ns-resize}.handle[data-dir="s"]{top:100%;left:50%;cursor:ns-resize}' +
    '.handle[data-dir="e"]{top:50%;left:100%;cursor:ew-resize}.handle[data-dir="w"]{top:50%;left:0;cursor:ew-resize}' +
    '.handle[data-dir="ne"]{top:0;left:100%;cursor:nesw-resize}.handle[data-dir="sw"]{top:100%;left:0;cursor:nesw-resize}' +
    '.handle[data-dir="nw"]{top:0;left:0;cursor:nwse-resize}.handle[data-dir="se"]{top:100%;left:100%;cursor:nwse-resize}' +
    '.label{position:absolute;left:-1px;top:-26px;background:#101218;color:#dfe2e9;border:1px solid #272c3e;border-radius:6px;padding:3px 8px;font:600 10.5px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:nowrap;pointer-events:none;box-shadow:0 4px 16px rgba(0,0,0,.45)}' +
    '.label.inside{top:4px;left:4px}' +
    '.label b{color:#4acb8a;font-weight:600}.label span{color:#80859a;margin-left:6px;font-weight:500}' +
    '.drop{position:fixed;pointer-events:none;display:none;background:' + ACCENT + ';border-radius:2px;box-shadow:0 0 0 2px rgba(34,197,94,.25)}' +
    '.ghost{position:fixed;pointer-events:none;display:none;border:1px solid ' + ACCENT + ';background:rgba(34,197,94,.12);border-radius:3px;box-sizing:border-box}' +
    '.marquee{position:fixed;pointer-events:none;display:none;border:1px solid ' + ACCENT + ';background:rgba(34,197,94,.12);box-sizing:border-box}' +
    '.toast{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);display:none;background:#101218;color:#dfe2e9;border:1px solid #272c3e;border-radius:99px;padding:6px 14px;font:500 11.5px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;box-shadow:0 8px 32px rgba(0,0,0,.5);white-space:nowrap}' +
    '</style>' +
    '<div class="hover"></div>' +
    '<div class="sel">' +
      '<div class="label"><b></b><span></span></div>' +
      '<div class="handle" data-dir="n"></div><div class="handle" data-dir="s"></div>' +
      '<div class="handle" data-dir="e"></div><div class="handle" data-dir="w"></div>' +
      '<div class="handle" data-dir="ne"></div><div class="handle" data-dir="nw"></div>' +
      '<div class="handle" data-dir="se"></div><div class="handle" data-dir="sw"></div>' +
    '</div>' +
    '<div class="drop"></div><div class="ghost"></div><div class="marquee"></div><div class="toast"></div>';
  var hoverBox = root.querySelector('.hover');
  var selBox = root.querySelector('.sel');
  var labelEl = selBox.querySelector('.label');
  var toastEl = root.querySelector('.toast');
  var marqueeEl = root.querySelector('.marquee');
  var pauseStyle = document.createElement('style');
  pauseStyle.setAttribute('data-ecc-ui-canvas', 'pause');
  pauseStyle.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}';

  function attachHost() { if (document.body && !host.isConnected) document.body.appendChild(host); }
  attachHost();

  var toastTimer = null;
  function toast(text) {
    toastEl.textContent = text;
    toastEl.style.display = 'block';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.style.display = 'none'; }, 1800);
  }

  // ---- element helpers ---------------------------------------------------------
  function isOurs(node) {
    return node === host || (node && node.getRootNode && node.getRootNode() === root) || (node && node.hasAttribute && node.hasAttribute('data-ecc-ui-canvas'));
  }
  function isElement(node) { return node && node.nodeType === 1; }
  function selectable(node) {
    return isElement(node) && !isOurs(node) && node !== document.documentElement && !/^(SCRIPT|STYLE|LINK|META|TITLE|HEAD|NOSCRIPT)$/.test(node.tagName);
  }
  function esc(value) {
    return (window.CSS && CSS.escape) ? CSS.escape(value) : String(value).replace(/[^a-zA-Z0-9_-]/g, function (c) { return '\\' + c; });
  }
  function elementChildren(parent) {
    var out = [];
    for (var i = 0; i < parent.children.length; i++) if (!isOurs(parent.children[i])) out.push(parent.children[i]);
    return out;
  }
  function indexIn(parent, el) { return elementChildren(parent).indexOf(el); }
  function nthOfType(el) {
    var n = 1;
    var sib = el;
    while ((sib = sib.previousElementSibling)) if (sib.tagName === el.tagName) n++;
    return n;
  }
  function stepFor(el) {
    var tag = el.tagName.toLowerCase();
    if (tag === 'body' || tag === 'html') return tag;
    var classes = Array.prototype.filter.call(el.classList, function (c) { return /^[A-Za-z_][\w-]*$/.test(c); }).slice(0, 2);
    var step = tag + classes.map(function (c) { return '.' + esc(c); }).join('');
    return step + ':nth-of-type(' + nthOfType(el) + ')';
  }
  // Prefer a unique id, else a type path scoped to the nearest id. Verified
  // unique so re-application after a reload lands on the same node.
  function selectorFor(el) {
    if (!isElement(el)) return 'body';
    if (el.id && /^[A-Za-z_][\w-]*$/.test(el.id) && document.querySelectorAll('#' + esc(el.id)).length === 1) return '#' + esc(el.id);
    var parts = [];
    var node = el;
    while (node && isElement(node) && node !== document.documentElement) {
      if (node !== el && node.id && /^[A-Za-z_][\w-]*$/.test(node.id) && document.querySelectorAll('#' + esc(node.id)).length === 1) {
        parts.unshift('#' + esc(node.id));
        break;
      }
      parts.unshift(stepFor(node));
      if (node.tagName === 'BODY') break;
      node = node.parentElement;
    }
    var selector = parts.join(' > ');
    try { if (document.querySelectorAll(selector).length === 1) return selector; } catch { /* fall through */ }
    return selector;
  }
  function resolve(selector) {
    try { var el = document.querySelector(selector); return el && !isOurs(el) ? el : null; } catch { return null; }
  }
  function snippetFor(el) {
    if (!isElement(el)) return '';
    if (el.tagName === 'IMG') return el.getAttribute('alt') || (el.getAttribute('src') || '').split('/').pop().slice(0, 80);
    if (el.tagName === 'INPUT') return (el.type || '').toLowerCase() === 'password' ? 'password' : (el.getAttribute('placeholder') || el.value || el.type);
    return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  function labelFor(el) {
    var tag = el.tagName.toLowerCase();
    var ident = el.id ? '#' + el.id : (el.classList.length ? '.' + Array.prototype.slice.call(el.classList, 0, 2).join('.') : '');
    return tag + ident;
  }
  function isTextEditable(el) {
    if (!isElement(el) || NON_TEXT_TAGS[el.tagName]) return false;
    if (el === document.body) return false;
    for (var i = 0; i < el.childNodes.length; i++) {
      var child = el.childNodes[i];
      if (child.nodeType === 3 && child.textContent.trim()) return true;
    }
    return el.children.length > 0 && !hasBlockChildren(el) && (el.innerText || '').trim().length > 0;
  }
  function hasBlockChildren(el) {
    for (var i = 0; i < el.children.length; i++) {
      var display = getComputedStyle(el.children[i]).display;
      if (display !== 'inline' && display !== 'inline-block') return true;
    }
    return false;
  }
  function px(value) { var n = parseFloat(value); return isFinite(n) ? n : 0; }
  function sides(cs, prefix, suffix) {
    var t = cs.getPropertyValue(prefix + '-top' + suffix), r = cs.getPropertyValue(prefix + '-right' + suffix);
    var b = cs.getPropertyValue(prefix + '-bottom' + suffix), l = cs.getPropertyValue(prefix + '-left' + suffix);
    if (t === r && r === b && b === l) return t;
    if (t === b && r === l) return t + ' ' + r;
    return t + ' ' + r + ' ' + b + ' ' + l;
  }
  function borderSummary(cs) {
    var width = cs.borderTopWidth;
    if (px(width) === 0 && px(cs.borderRightWidth) === 0 && px(cs.borderBottomWidth) === 0 && px(cs.borderLeftWidth) === 0) return 'none';
    return width + ' ' + cs.borderTopStyle + ' ' + cs.borderTopColor;
  }
  function styleReport(el) {
    var cs = getComputedStyle(el);
    var isFlexOrGrid = cs.display.indexOf('flex') >= 0 || cs.display.indexOf('grid') >= 0;
    var rows = [
      ['width', cs.width],
      ['height', cs.height],
      ['background-color', cs.backgroundColor],
      ['background-image', cs.backgroundImage === 'none' ? null : cs.backgroundImage],
      ['color', cs.color],
      ['border', borderSummary(cs)],
      ['border-radius', cs.borderTopLeftRadius],
      ['box-shadow', cs.boxShadow],
      ['padding', sides(cs, 'padding', '')],
      ['margin', sides(cs, 'margin', '')],
      ['gap', isFlexOrGrid ? (cs.rowGap === cs.columnGap ? cs.rowGap : cs.rowGap + ' ' + cs.columnGap) : null],
      ['font-size', cs.fontSize],
      ['font-weight', cs.fontWeight],
      ['font-family', cs.fontFamily],
      ['line-height', cs.lineHeight],
      ['text-align', cs.textAlign],
      ['opacity', cs.opacity],
      ['display', cs.display]
    ];
    var out = [];
    for (var i = 0; i < rows.length; i++) {
      if (rows[i][1] === null || rows[i][1] === undefined || rows[i][1] === '') continue;
      out.push({ property: rows[i][0], value: rows[i][1], inline: el.style.getPropertyValue(rows[i][0]) || '', resettable: Object.prototype.hasOwnProperty.call(RESET_VALUES, rows[i][0]) });
    }
    return out;
  }
  function describe(el) {
    var rect = el.getBoundingClientRect();
    return {
      selector: selectorFor(el),
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      classes: Array.prototype.slice.call(el.classList, 0, 6),
      snippet: snippetFor(el),
      size: { width: Math.round(rect.width), height: Math.round(rect.height) },
      editable: isTextEditable(el),
      isImage: el.tagName === 'IMG'
    };
  }
  function breadcrumbFor(el) {
    var trail = [];
    var node = el;
    while (node && isElement(node) && node !== document.documentElement) {
      trail.unshift({ selector: selectorFor(node), label: labelFor(node) });
      if (node.tagName === 'BODY') break;
      node = node.parentElement;
    }
    return trail.slice(-6);
  }

  // ---- overlay positioning -------------------------------------------------
  function place(box, rect) {
    box.style.display = 'block';
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = Math.max(0, rect.width) + 'px';
    box.style.height = Math.max(0, rect.height) + 'px';
  }
  function selectionBounds(nodes) {
    var boxes = nodes.map(function (el) { return el.getBoundingClientRect(); });
    var left = Math.min.apply(null, boxes.map(function (r) { return r.left; }));
    var top = Math.min.apply(null, boxes.map(function (r) { return r.top; }));
    var right = Math.max.apply(null, boxes.map(function (r) { return r.right; }));
    var bottom = Math.max.apply(null, boxes.map(function (r) { return r.bottom; }));
    return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
  }
  function updateBoxes() {
    selection = selection.filter(function (el) { return el.isConnected; });
    selected = selection[0] || null;
    if (mode !== 'edit') { hoverBox.style.display = 'none'; selBox.style.display = 'none'; return; }
    if (hovered && hovered.isConnected && selection.indexOf(hovered) < 0) place(hoverBox, hovered.getBoundingClientRect());
    else hoverBox.style.display = 'none';
    if (selected) {
      var rect = selectionBounds(selection);
      place(selBox, rect);
      labelEl.querySelector('b').textContent = selection.length > 1 ? selection.length + ' components' : labelFor(selected);
      labelEl.querySelector('span').textContent = Math.round(rect.width) + ' × ' + Math.round(rect.height);
      labelEl.classList.toggle('inside', rect.top < 30);
    } else selBox.style.display = 'none';
  }
  var rafPending = false;
  function scheduleBoxes() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(function () { rafPending = false; updateBoxes(); });
  }

  // ---- selection -----------------------------------------------------------------
  var GROUP_ATTR = 'data-kairos-canvas-group';
  function groupMembers(el) {
    var grouped = el.closest('[' + GROUP_ATTR + ']');
    var id = grouped && grouped.getAttribute(GROUP_ATTR);
    return id ? Array.from(document.querySelectorAll('[' + GROUP_ATTR + ']')).filter(function (node) { return node.getAttribute(GROUP_ATTR) === id; }) : [el];
  }
  function postSelection() {
    if (batching) return;
    if (!selected || !selected.isConnected) { post({ type: 'uc:selection', selection: null }); return; }
    var info = describe(selected);
    var bounds = selectionBounds(selection);
    info.size = { width: Math.round(bounds.width), height: Math.round(bounds.height) };
    info.count = selection.length;
    info.members = selection.map(describe);
    info.grouped = selection.some(function (el) { return el.hasAttribute(GROUP_ATTR); });
    info.styles = styleReport(selected);
    info.breadcrumb = breadcrumbFor(selected);
    post({ type: 'uc:selection', selection: info });
  }
  function selectMany(nodes) {
    if (editing) commitTextEdit();
    selection = Array.from(new Set(nodes)).filter(function (el, i, all) {
      return selectable(el) && el.isConnected && !all.some(function (other) { return other !== el && other.contains(el); });
    });
    selected = selection[0] || null;
    updateBoxes();
    postSelection();
  }
  function select(el) { selectMany(selectable(el) ? [el] : []); }
  function deselect() { selectMany([]); }

  // ---- edit log -----------------------------------------------------------------
  function newEdit(kind, el, detail) {
    editSeq += 1;
    var edit = { id: 'e' + editSeq + '-' + Date.now().toString(36), kind: kind, selector: selectorFor(el), tag: el.tagName.toLowerCase(), snippet: snippetFor(el), at: new Date().toISOString() };
    for (var key in detail) if (Object.prototype.hasOwnProperty.call(detail, key)) edit[key] = detail[key];
    return edit;
  }
  function publicEdit(edit) {
    var out = {};
    for (var key in edit) if (Object.prototype.hasOwnProperty.call(edit, key) && key.charAt(0) !== '_') out[key] = edit[key];
    return out;
  }
  function postEdits() {
    if (batching) return;
    post({ type: 'uc:edits', edits: edits.map(publicEdit), canUndo: edits.some(function (e) { return !e.stale; }), canRedo: redoStack.length > 0 });
  }
  function record(edit) {
    edits.push(edit);
    redoStack = [];
    postEdits();
    postSelection();
    scheduleBoxes();
  }
  function insertAt(parent, el, index) {
    var kids = elementChildren(parent).filter(function (k) { return k !== el; });
    var ref = index < kids.length ? kids[index] : null;
    parent.insertBefore(el, ref);
  }
  function applyInline(el, values) {
    for (var prop in values) if (Object.prototype.hasOwnProperty.call(values, prop)) {
      if (values[prop] === '' || values[prop] === null || values[prop] === undefined) el.style.removeProperty(prop);
      else el.style.setProperty(prop, values[prop]);
    }
  }
  function captureInline(el, props) {
    var out = {};
    for (var i = 0; i < props.length; i++) out[props[i]] = el.style.getPropertyValue(props[i]);
    return out;
  }
  function contentBoxDelta(el, cs) {
    if (cs.boxSizing === 'border-box') return { w: 0, h: 0 };
    return {
      w: px(cs.paddingLeft) + px(cs.paddingRight) + px(cs.borderLeftWidth) + px(cs.borderRightWidth),
      h: px(cs.paddingTop) + px(cs.paddingBottom) + px(cs.borderTopWidth) + px(cs.borderBottomWidth)
    };
  }
  function sizeStyles(el, width, height) {
    var cs = getComputedStyle(el);
    var delta = contentBoxDelta(el, cs);
    var out = {};
    if (width !== undefined && width !== null) out.width = Math.max(1, Math.round(width - delta.w)) + 'px';
    if (height !== undefined && height !== null) out.height = Math.max(1, Math.round(height - delta.h)) + 'px';
    var parent = el.parentElement;
    if (parent && getComputedStyle(parent).display.indexOf('flex') >= 0 && cs.flexGrow !== '0') out.flex = '0 0 auto';
    if (el.tagName === 'IMG' && (width !== undefined || height !== undefined)) {
      if (width !== undefined && height === undefined) out.height = 'auto';
      out['max-width'] = 'none';
    }
    return out;
  }

  // Apply a recorded edit to the live document. The el argument is the element the
  // edit targets (resolved by selector during re-application). Returns false
  // when the document no longer matches, so the edit can be flagged stale.
  function applyEdit(edit, el) {
    if (edit.kind === 'transform' || edit.kind === 'group') {
      var targets = (edit.targets || []).map(function (target) { return resolve(target.selector); });
      if (!targets.length || targets.some(function (target) { return !target; })) return false;
      edit._targets = targets;
      targets.forEach(function (target, i) {
        if (edit.kind === 'transform') applyInline(target, edit.targets[i].after);
        else if (edit.targets[i].after) target.setAttribute(GROUP_ATTR, edit.targets[i].after);
        else target.removeAttribute(GROUP_ATTR);
      });
      return true;
    }
    el = el || resolve(edit.selector);
    if (edit.kind === 'remove') {
      if (!el) return false;
      var parent = el.parentElement;
      edit._el = el;
      edit._parent = parent;
      edit._index = indexIn(parent, el);
      el.remove();
      return true;
    }
    if (!el) return false;
    if (edit.kind === 'text') {
      if (edit._htmlBefore === undefined) edit._htmlBefore = el.innerHTML;
      el.innerHTML = edit.htmlAfter !== undefined ? edit.htmlAfter : '';
      if (edit.htmlAfter === undefined) el.textContent = edit.after;
      edit._el = el;
      return true;
    }
    if (edit.kind === 'resize') {
      var styles = sizeStyles(el, edit.width, edit.height);
      if (!edit._inlineBefore) edit._inlineBefore = captureInline(el, Object.keys(styles));
      applyInline(el, styles);
      edit._el = el;
      return true;
    }
    if (edit.kind === 'nudge') {
      var cs = getComputedStyle(el);
      if (!edit._inlineBefore) edit._inlineBefore = captureInline(el, ['position', 'left', 'top']);
      var baseLeft = px(el.style.left), baseTop = px(el.style.top);
      var next = { left: (baseLeft + edit.dx) + 'px', top: (baseTop + edit.dy) + 'px' };
      if (cs.position === 'static') next.position = 'relative';
      applyInline(el, next);
      edit._el = el;
      return true;
    }
    if (edit.kind === 'move') {
      var target = resolve(edit.to.parent);
      if (!target) return false;
      edit._fromParent = el.parentElement;
      edit._fromIndex = indexIn(el.parentElement, el);
      insertAt(target, el, edit.to.index);
      edit._el = el;
      return true;
    }
    if (edit.kind === 'style') {
      if (!edit._inlineBefore) edit._inlineBefore = captureInline(el, [edit.property]);
      var value = edit.after === null ? RESET_VALUES[edit.property] : edit.after;
      if (value === undefined) return false;
      el.style.setProperty(edit.property, value);
      edit._el = el;
      return true;
    }
    if (edit.kind === 'input') {
      if (edit.radioGroup) return replayRadioGroup(edit, el, 'after');
      replayControlValue(el, edit.after);
      edit._el = el;
      return true;
    }
    return false;
  }
  function revertEdit(edit) {
    if (edit.stale) return false;
    if (edit.kind === 'transform' || edit.kind === 'group') {
      (edit.targets || []).forEach(function (target, i) {
        var node = edit._targets && edit._targets[i] && edit._targets[i].isConnected ? edit._targets[i] : resolve(target.selector);
        if (!node) return;
        if (edit.kind === 'transform') applyInline(node, target.before);
        else if (target.before) node.setAttribute(GROUP_ATTR, target.before);
        else node.removeAttribute(GROUP_ATTR);
      });
      return true;
    }
    var el = edit._el && edit._el.isConnected ? edit._el : (edit.kind === 'remove' ? edit._el : resolve(edit.selector));
    if (edit.kind === 'remove') {
      if (!el || !edit._parent) return false;
      insertAt(edit._parent, el, edit._index);
      return true;
    }
    if (!el) return false;
    if (edit.kind === 'text') { el.innerHTML = edit._htmlBefore !== undefined ? edit._htmlBefore : edit.before; return true; }
    if (edit.kind === 'input') {
      if (edit.radioGroup) return replayRadioGroup(edit, el, 'before');
      replayControlValue(el, edit.before); return true;
    }
    if (edit.kind === 'resize' || edit.kind === 'nudge' || edit.kind === 'style') { applyInline(el, edit._inlineBefore || {}); return true; }
    if (edit.kind === 'move') {
      if (!edit._fromParent) return false;
      insertAt(edit._fromParent, el, edit._fromIndex);
      return true;
    }
    return false;
  }
  function undo() {
    var transaction = null;
    for (var i = edits.length - 1; i >= 0; i--) {
      if (edits[i].stale) continue;
      if (transaction && edits[i].transaction !== transaction) break;
      var edit = edits.splice(i, 1)[0];
      revertEdit(edit);
      redoStack.push(edit);
      if (edit.kind === 'remove' && edit._el) select(edit._el);
      transaction = edit.transaction;
      if (!transaction) break;
    }
    postEdits(); postSelection(); scheduleBoxes();
  }
  function redo() {
    var transaction = null;
    while (redoStack.length) {
      var next = redoStack[redoStack.length - 1];
      if (transaction && next.transaction !== transaction) break;
      var edit = redoStack.pop();
      if (applyEdit(edit, edit._el && edit._el.isConnected ? edit._el : null)) edits.push(edit);
      transaction = edit.transaction;
      if (!transaction) break;
    }
    postEdits(); postSelection(); scheduleBoxes();
  }
  function resetAll() {
    for (var i = edits.length - 1; i >= 0; i--) revertEdit(edits[i]);
    edits = [];
    redoStack = [];
    postEdits();
    postSelection();
    scheduleBoxes();
    toast('All edits reverted');
  }
  // After the agent rewrites the file the frame reloads from scratch; the
  // shell hands back the edit log and we replay it in order. Edits whose
  // selector no longer resolves stay in the log, flagged stale, so the human
  // and the agent both see what did not survive.
  function restore(payload) {
    var incoming = Array.isArray(payload.edits) ? payload.edits : [];
    edits = [];
    redoStack = [];
    for (var i = 0; i < incoming.length; i++) {
      var edit = {};
      for (var key in incoming[i]) if (Object.prototype.hasOwnProperty.call(incoming[i], key)) edit[key] = incoming[i][key];
      delete edit.stale;
      if (!applyEdit(edit, null)) edit.stale = true;
      edits.push(edit);
      var seq = parseInt(String(edit.id).slice(1), 10);
      if (seq > editSeq) editSeq = seq;
    }
    if (payload.scroll) window.scrollTo(payload.scroll.x || 0, payload.scroll.y || 0);
    if (payload.selection) { var el = resolve(payload.selection); if (el) select(el); }
    updateBoxes();
    postEdits();
    postSelection();
  }

  // ---- form input tracking -----------------------------------------------------
  // Answers typed in interact mode live in DOM properties, not attributes, so
  // nothing else sees them. Each changed control gets one 'input' edit (new
  // changes update it), replayed after reloads and baked into exports.
  function controlFor(target) {
    if (!isElement(target) || isOurs(target)) return null;
    var tag = target.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') return null;
    if (tag === 'INPUT' && (target.type || '').toLowerCase() === 'file') return null;
    return target;
  }
  function controlValue(el) {
    var type = (el.type || '').toLowerCase();
    if (el.tagName === 'SELECT' && el.multiple) {
      var values = [];
      for (var i = 0; i < el.options.length; i++) if (el.options[i].selected) values.push(el.options[i].value);
      return values;
    }
    if (type === 'checkbox' || type === 'radio') return el.checked;
    return el.value;
  }
  function controlDefault(el) {
    var type = (el.type || '').toLowerCase();
    if (el.tagName === 'SELECT') {
      if (el.multiple) {
        var values = [];
        for (var i = 0; i < el.options.length; i++) if (el.options[i].defaultSelected) values.push(el.options[i].value);
        return values;
      }
      for (var j = 0; j < el.options.length; j++) if (el.options[j].defaultSelected) return el.options[j].value;
      return el.options.length ? el.options[0].value : '';
    }
    if (type === 'checkbox' || type === 'radio') return el.defaultChecked;
    return el.defaultValue;
  }
  function setControlValue(el, value) {
    var type = (el.type || '').toLowerCase();
    if (el.tagName === 'SELECT') {
      if (el.multiple && Array.isArray(value)) {
        for (var i = 0; i < el.options.length; i++) el.options[i].selected = value.indexOf(el.options[i].value) >= 0;
        return;
      }
      el.value = value == null ? '' : String(value);
      return;
    }
    if (type === 'checkbox' || type === 'radio') { el.checked = Boolean(value); return; }
    el.value = value == null ? '' : String(value);
  }
  function sameValue(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  // Replay sets the value and fires the events a real change would, so the
  // page's own scripts absorb the answer into their state (and localStorage).
  // The suppression flag keeps those synthetic events out of the edit log.
  var trackingSuppressed = 0;
  var radioValues = new WeakMap();
  function radioGroup(el) {
    if (!el.name) return [el];
    return Array.from(el.getRootNode().querySelectorAll('input')).filter(function (other) {
      return other.type === 'radio' && other.name === el.name && other.form === el.form && !isOurs(other);
    });
  }
  function rememberRadios(group) {
    group.forEach(function (el) { radioValues.set(el, el.checked); });
  }
  rememberRadios(Array.from(document.querySelectorAll('input')).filter(function (el) { return el.type === 'radio'; }));
  // Capture dynamically inserted or script-initialized controls before activation.
  function prepareRadioInput(e) {
    var el = controlFor(e.target);
    if (el && el.type === 'radio') rememberRadios(radioGroup(el));
  }
  document.addEventListener('pointerdown', prepareRadioInput, true);
  document.addEventListener('keydown', prepareRadioInput, true);

  function replayRadioGroup(edit, el, direction) {
    if (el.type !== 'radio' || !Array.isArray(edit.radioGroup) || !edit.radioGroup.length) return false;
    var group = radioGroup(el);
    var controls = edit.radioGroup.map(function (item) { return item && resolve(item.selector); });
    // Resolve and validate the entire group before changing any live control.
    if (controls.length !== group.length || new Set(controls).size !== controls.length ||
        controls.some(function (control, i) {
          return group.indexOf(control) < 0 || typeof edit.radioGroup[i].before !== 'boolean' ||
            typeof edit.radioGroup[i].after !== 'boolean';
        })) return false;
    trackingSuppressed++;
    try {
      controls.forEach(function (control) { control.checked = false; });
      controls.forEach(function (control, i) { control.checked = edit.radioGroup[i][direction]; });
      rememberRadios(controls);
      controls.forEach(function (control) {
        control.dispatchEvent(new Event('input', { bubbles: true }));
        control.dispatchEvent(new Event('change', { bubbles: true }));
      });
    } finally {
      rememberRadios(controls);
      trackingSuppressed--;
    }
    edit._el = el;
    return true;
  }

  function trackRadioInput(el) {
    var group = radioGroup(el);
    var states = group.map(function (control) {
      return { selector: selectorFor(control),
        before: radioValues.has(control) ? radioValues.get(control) : control.defaultChecked,
        after: control.checked };
    });
    rememberRadios(group);
    if (!states.some(function (state) { return state.before !== state.after; })) return;
    var ownState = states[group.indexOf(el)];
    var edit = newEdit('input', el, {
      before: ownState.before, after: ownState.after, inputType: 'radio', radioGroup: states
    });
    edit._el = el;
    record(edit);
  }

  function replayControlValue(el, value) {
    trackingSuppressed++;
    try {
      setControlValue(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch { /* replay must never break on a page listener's error */ }
    if (el.type === 'radio') rememberRadios(radioGroup(el));
    trackingSuppressed--;
  }
  function trackInput(el) {
    var selector = selectorFor(el);
    var after = controlValue(el);
    for (var i = edits.length - 1; i >= 0; i--) {
      var existing = edits[i];
      if (existing.kind !== 'input' || existing.selector !== selector || existing.stale) continue;
      existing.after = after;
      existing.at = new Date().toISOString();
      existing._el = el;
      postEdits();
      return;
    }
    var before = controlDefault(el);
    if (sameValue(before, after)) return;
    var edit = newEdit('input', el, { before: before, after: after, inputType: el.tagName === 'INPUT' ? (el.type || 'text').toLowerCase() : el.tagName.toLowerCase() });
    edit._el = el;
    record(edit);
  }
  function trackInputEvent(e) {
    if (trackingSuppressed) return;
    var el = controlFor(e.target);
    if (!el) return;
    // Checking one radio clears its group; undo the whole selection together.
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'radio') {
      trackRadioInput(el);
      return;
    }
    trackInput(el);
  }
  document.addEventListener('input', trackInputEvent, true);
  document.addEventListener('change', trackInputEvent, true);

  // ---- text editing ----------------------------------------------------------
  function startTextEdit(el) {
    if (!isTextEditable(el)) { toast('This element has no editable text'); return; }
    if (editing) commitTextEdit();
    editing = { el: el, before: el.innerText, htmlBefore: el.innerHTML };
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('data-ecc-ui-canvas-editing', '');
    el.focus();
    try {
      var range = document.createRange();
      range.selectNodeContents(el);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch { /* selection APIs unavailable */ }
    selBox.classList.add('editing');
    post({ type: 'uc:status', text: 'Editing text · Enter saves · Shift+Enter for a new line · Esc cancels' });
  }
  function finishTextEdit(cancel) {
    if (!editing) return;
    var el = editing.el;
    el.removeAttribute('contenteditable');
    el.removeAttribute('data-ecc-ui-canvas-editing');
    selBox.classList.remove('editing');
    var state = editing;
    editing = null;
    if (cancel) { el.innerHTML = state.htmlBefore; post({ type: 'uc:status', text: '' }); scheduleBoxes(); return; }
    if (el.innerHTML !== state.htmlBefore) {
      var edit = newEdit('text', el, { before: state.before, after: el.innerText, htmlAfter: el.innerHTML });
      edit._htmlBefore = state.htmlBefore;
      edit._el = el;
      record(edit);
      toast('Text updated');
    }
    post({ type: 'uc:status', text: '' });
    scheduleBoxes();
  }
  function commitTextEdit() { finishTextEdit(false); }

  // ---- selection and affine transforms ---------------------------------------
  // Transform each selected root in place, so flex/grid layouts and DOM ancestry
  // stay intact. A logical group is a persistent shared attribute, not a wrapper
  // that would change the page's layout or invalidate its selectors.
  var TRANSFORM_PROPS = ['transform', 'transform-origin', 'display'];
  function rotationMatrix(degrees) { return new DOMMatrix().rotate(degrees); }
  function individualMatrix(cs) {
    var result = new DOMMatrix();
    if (cs.rotate && cs.rotate !== 'none') result = result.rotate(parseFloat(cs.rotate) || 0);
    if (cs.scale && cs.scale !== 'none') {
      var parts = cs.scale.split(/\s+/).map(Number);
      result = result.scale(parts[0], parts.length > 1 ? parts[1] : parts[0]);
    }
    return result;
  }
  function ancestorMatrix(el) {
    var chain = [], node = el.parentElement, result = new DOMMatrix();
    while (node) { chain.unshift(node); node = node.parentElement; }
    chain.forEach(function (parent) {
      var cs = getComputedStyle(parent);
      result = result.multiply(individualMatrix(cs)).multiply(new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform));
      var zoom = parseFloat(cs.zoom);
      if (isFinite(zoom) && zoom > 0) result = result.scale(zoom);
    });
    result = result.multiply(individualMatrix(getComputedStyle(el)));
    result.e = 0; result.f = 0;
    return result;
  }
  function captureTransform() {
    var bounds = selectionBounds(selection);
    return { bounds: bounds, items: selection.map(function (el) {
      var cs = getComputedStyle(el), rect = el.getBoundingClientRect();
      var matrix = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
      var origin = cs.transformOrigin.split(/\s+/).map(px);
      var width = el.offsetWidth || rect.width, height = el.offsetHeight || rect.height;
      var ox = (origin[0] || 0) - width / 2, oy = (origin[1] || 0) - height / 2;
      // Move the transform origin to the center without changing the rendered page.
      matrix.e += ox - matrix.a * ox - matrix.c * oy;
      matrix.f += oy - matrix.b * ox - matrix.d * oy;
      return { el: el, selector: selectorFor(el), before: captureInline(el, TRANSFORM_PROPS), matrix: matrix,
        parent: ancestorMatrix(el), inline: cs.display === 'inline', cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2 };
    }) };
  }
  function transformLive(state, dx, dy, sx, sy, degrees, anchorX, anchorY) {
    var bounds = state.bounds;
    var cx = anchorX === undefined ? bounds.left + bounds.width / 2 : anchorX;
    var cy = anchorY === undefined ? bounds.top + bounds.height / 2 : anchorY;
    var delta = rotationMatrix(degrees || 0).scale(sx, sy);
    state.items.forEach(function (item) {
      var parent = item.parent, inverse = parent.inverse();
      var local = inverse.multiply(delta).multiply(parent).multiply(item.matrix);
      var point = delta.transformPoint({ x: item.cx - cx, y: item.cy - cy });
      var offset = inverse.transformPoint({ x: point.x + cx + dx - item.cx, y: point.y + cy + dy - item.cy });
      local.e = item.matrix.e + offset.x; local.f = item.matrix.f + offset.y;
      if (![local.a, local.b, local.c, local.d, local.e, local.f].every(Number.isFinite)) return;
      applyInline(item.el, { transform: local.toString(), 'transform-origin': 'center center' });
      if (item.inline) item.el.style.display = 'inline-block';
    });
    updateBoxes();
  }
  function finishTransform(state, label) {
    var targets = state.items.map(function (item) { return { selector: item.selector, before: item.before, after: captureInline(item.el, TRANSFORM_PROPS) }; });
    if (targets.every(function (target) { return JSON.stringify(target.before) === JSON.stringify(target.after); })) return;
    var last = edits.length ? edits[edits.length - 1] : null;
    if (label === 'move' && last && last.kind === 'transform' && last.action === label && !last.stale &&
        Date.now() - Date.parse(last.at) < 1500 && last.targets.length === targets.length &&
        targets.every(function (target, i) { return last.targets[i].selector === target.selector && last._targets[i] === state.items[i].el; })) {
      targets.forEach(function (target, i) { last.targets[i].after = target.after; });
      last.at = new Date().toISOString(); redoStack = [];
      postEdits(); postSelection(); scheduleBoxes(); return;
    }
    var edit = newEdit('transform', state.items[0].el, { action: label, targets: targets });
    edit._targets = state.items.map(function (item) { return item.el; });
    record(edit);
  }
  function transformSelection(dx, dy, sx, sy, degrees) {
    if (!selected || selected === document.body) return;
    var state = captureTransform();
    transformLive(state, dx || 0, dy || 0, sx === undefined ? 1 : sx, sy === undefined ? 1 : sy, degrees || 0);
    finishTransform(state, degrees ? 'rotate' : sx !== undefined ? 'scale' : 'move');
  }
  function groupSelection(ungroup) {
    if (!selected || (!ungroup && selection.length < 2)) return;
    var id = ungroup ? null : 'g-' + Date.now().toString(36) + '-' + (++editSeq);
    var edit = newEdit('group', selected, { action: ungroup ? 'ungroup' : 'group', targets: selection.map(function (el) {
      return { selector: selectorFor(el), before: el.getAttribute(GROUP_ATTR), after: id };
    }) });
    if (applyEdit(edit)) record(edit);
  }
  function startResize(dir, event) {
    if (!selected || selected === document.body) return;
    gesture = { kind: 'resize', dir: dir, x0: event.clientX, y0: event.clientY, state: captureTransform(), moved: false };
  }
  function doResize(event) {
    var g = gesture, bounds = g.state.bounds;
    var dx = event.clientX - g.x0, dy = event.clientY - g.y0;
    var sx = g.dir.indexOf('e') >= 0 ? 1 + dx / bounds.width : g.dir.indexOf('w') >= 0 ? 1 - dx / bounds.width : 1;
    var sy = g.dir.indexOf('s') >= 0 ? 1 + dy / bounds.height : g.dir.indexOf('n') >= 0 ? 1 - dy / bounds.height : 1;
    sx = Math.max(0.02, sx); sy = Math.max(0.02, sy);
    if (event.shiftKey && g.dir.length === 2) sx = sy = Math.max(sx, sy);
    var ax = g.dir.indexOf('w') >= 0 ? bounds.right : bounds.left;
    var ay = g.dir.indexOf('n') >= 0 ? bounds.bottom : bounds.top;
    transformLive(g.state, 0, 0, sx, sy, 0, ax, ay);
    g.moved = true;
  }
  function startPress(el, event) {
    gesture = { kind: 'press', el: el, x0: event.clientX, y0: event.clientY, additive: event.shiftKey,
      moving: selection.some(function (node) { return node === el || node.contains(el); }) && selected !== document.body,
      previous: selection.slice() };
  }
  function beginDrag(event) {
    if (gesture.moving) { gesture.kind = 'translate'; gesture.state = captureTransform(); }
    else { gesture.kind = 'marquee'; hoverBox.style.display = 'none'; }
    document.documentElement.setAttribute('data-ecc-ui-canvas-noselect', '');
    doDrag(event);
  }
  function marqueeSelection(rect) {
    var contained = Array.from(document.body.querySelectorAll('*')).filter(function (el) {
      if (!selectable(el)) return false;
      var box = el.getBoundingClientRect(), cs = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none' &&
        box.left >= rect.left && box.top >= rect.top && box.right <= rect.right && box.bottom <= rect.bottom;
    });
    // A group is selected only if all its members are fully within the region.
    return contained.filter(function (el) { return groupMembers(el).every(function (member) { return contained.indexOf(member) >= 0; }); });
  }
  function doDrag(event) {
    var g = gesture;
    if (g.kind === 'translate') transformLive(g.state, event.clientX - g.x0, event.clientY - g.y0, 1, 1, 0);
    else if (g.kind === 'marquee') {
      g.rect = { left: Math.min(g.x0, event.clientX), top: Math.min(g.y0, event.clientY),
        right: Math.max(g.x0, event.clientX), bottom: Math.max(g.y0, event.clientY),
        width: Math.abs(event.clientX - g.x0), height: Math.abs(event.clientY - g.y0) };
      place(marqueeEl, g.rect);
    }
  }
  function finishGesture(cancel) {
    var g = gesture;
    if (!g) return;
    gesture = null;
    document.documentElement.removeAttribute('data-ecc-ui-canvas-noselect');
    marqueeEl.style.display = 'none';
    if (cancel) {
      if (g.state) g.state.items.forEach(function (item) { applyInline(item.el, item.before); });
      updateBoxes();
      return;
    }
    if (g.kind === 'translate' || (g.kind === 'resize' && g.moved)) finishTransform(g.state, g.kind === 'resize' ? 'scale' : 'move');
    else if (g.kind === 'marquee') selectMany((g.additive ? g.previous : []).concat(marqueeSelection(g.rect)));
    else if (g.kind === 'press') {
      if (g.additive) {
        var members = groupMembers(g.el), removing = members.some(function (member) { return g.previous.indexOf(member) >= 0; });
        selectMany(removing ? g.previous.filter(function (el) { return members.indexOf(el) < 0; }) : g.previous.concat(members));
      } else if (g.el === document.body) deselect();
      else if (!g.moving) selectMany(groupMembers(g.el));
      else if (g.previous.indexOf(g.el) < 0) select(g.el);
    }
    post({ type: 'uc:status', text: '' });
    postSelection();
    updateBoxes();
  }
  function nudgeBy(dx, dy) { transformSelection(dx, dy); }

  function removeSelected() {
    if (!selected || selected === document.body) { toast('Select an element to remove'); return; }
    if (selection.length > 1) {
      var nodes = selection.slice(), transaction = 'remove-' + Date.now();
      batching++;
      try { nodes.forEach(function (node) { selectMany([node]); removeSelected(); edits[edits.length - 1].transaction = transaction; }); } finally { batching--; }
      selectMany([]); postEdits(); return;
    }
    var el = selected;
    var parent = el.parentElement;
    var edit = newEdit('remove', el, { outerHTML: el.outerHTML.slice(0, 20000), from: { parent: selectorFor(parent), index: indexIn(parent, el) } });
    edit._el = el;
    edit._parent = parent;
    edit._index = indexIn(parent, el);
    el.remove();
    selection = parent && parent !== document.documentElement ? [parent] : [];
    selected = selection[0] || null;
    record(edit);
    toast('Removed ' + edit.tag + ' · Cmd/Ctrl+Z to undo');
  }
  function setStyle(property, value) {
    if (!selected) return;
    if (selection.length > 1) {
      var nodes = selection.slice(), transaction = 'style-' + Date.now();
      var tail = edits.slice(-nodes.length);
      if (tail.length === nodes.length && tail[0].transaction && tail.every(function (edit, i) {
        return edit.kind === 'style' && edit.property === property && edit._el === nodes[i] && !edit.stale &&
          edit.transaction === tail[0].transaction && Date.now() - Date.parse(edit.at) < 2500;
      })) {
        tail.forEach(function (edit, i) {
          nodes[i].style.setProperty(property, value === null ? RESET_VALUES[property] : value);
          edit.after = value; edit.at = new Date().toISOString();
        });
        redoStack = []; postEdits(); postSelection(); scheduleBoxes(); return;
      }
      batching++;
      try { nodes.forEach(function (node) { selection = [node]; selected = node; setStyle(property, value); if (edits.length) edits[edits.length - 1].transaction = transaction; }); } finally { batching--; }
      selection = nodes; selected = nodes[0]; postEdits(); postSelection(); return;
    }
    if (!/^[a-z][a-z0-9-]*$/.test(property)) return;
    var cs = getComputedStyle(selected);
    var before = cs.getPropertyValue(property);
    var last = edits.length ? edits[edits.length - 1] : null;
    if (last && last.kind === 'style' && !last.transaction && last.property === property && last._el === selected && !last.stale && Date.now() - Date.parse(last.at) < 2500) {
      selected.style.setProperty(property, value === null ? RESET_VALUES[property] : value);
      last.after = value;
      redoStack = [];
      last.at = new Date().toISOString();
      postEdits();
      postSelection();
      scheduleBoxes();
      return;
    }
    var edit = newEdit('style', selected, { property: property, before: before, after: value });
    edit._inlineBefore = captureInline(selected, [property]);
    edit._el = selected;
    if (!applyEdit(edit, selected)) { toast('Cannot change ' + property); return; }
    record(edit);
  }
  function setSize(width, height) {
    if (!selected) return;
    if ((width != null && (!isFinite(width) || width < 1)) || (height != null && (!isFinite(height) || height < 1))) return;
    var bounds = selectionBounds(selection);
    if (!bounds.width || !bounds.height) return;
    transformSelection(0, 0, width == null ? 1 : width / bounds.width, height == null ? 1 : height / bounds.height);
  }

  // ---- export -------------------------------------------------------------------
  // Form answers live in DOM properties; sync them into attributes first so
  // the serialized markup holds exactly what the human sees.
  function bakeFormState() {
    var controls = document.querySelectorAll('input,textarea,select');
    for (var i = 0; i < controls.length; i++) {
      var el = controls[i];
      if (isOurs(el)) continue;
      var type = (el.type || '').toLowerCase();
      if (el.tagName === 'TEXTAREA') { el.textContent = el.value; continue; }
      if (el.tagName === 'SELECT') {
        for (var j = 0; j < el.options.length; j++) el.options[j].toggleAttribute('selected', el.options[j].selected);
        continue;
      }
      if (type === 'checkbox' || type === 'radio') el.toggleAttribute('checked', el.checked);
      else if (type !== 'file') el.setAttribute('value', el.value);
    }
  }
  function exportHtml() {
    if (editing) commitTextEdit();
    bakeFormState();
    var clone = document.documentElement.cloneNode(true);
    var junk = clone.querySelectorAll('[data-ecc-ui-canvas],[data-ecc-plan-canvas]');
    for (var i = 0; i < junk.length; i++) junk[i].remove();
    var scripts = clone.querySelectorAll('script[src*="/ui-editor.js"],script[src*="/sdk.js"]');
    for (var j = 0; j < scripts.length; j++) scripts[j].remove();
    var marked = clone.querySelectorAll('[contenteditable],[data-ecc-ui-canvas-editing]');
    for (var k = 0; k < marked.length; k++) { marked[k].removeAttribute('contenteditable'); marked[k].removeAttribute('data-ecc-ui-canvas-editing'); }
    clone.removeAttribute('data-ecc-ui-canvas-noselect');
    if (originalTouchAction) clone.style.touchAction = originalTouchAction; else clone.style.removeProperty('touch-action');
    var doctype = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>\n' : '<!DOCTYPE html>\n';
    return doctype + clone.outerHTML + '\n';
  }

  // ---- DOM events ----------------------------------------------------------------
  var noSelectStyle = document.createElement('style');
  noSelectStyle.setAttribute('data-ecc-ui-canvas', 'noselect');
  var noSelectRules = '[data-ecc-ui-canvas-noselect] *{user-select:none!important;cursor:inherit}';
  noSelectStyle.textContent = noSelectRules;
  if (document.head) document.head.appendChild(noSelectStyle);

  function touchPoint(e) { return { x: e.screenX, y: e.screenY, clientX: e.clientX, clientY: e.clientY }; }
  function stopTouchEvent(e) { e.preventDefault(); e.stopPropagation(); }
  function endViewTouches() {
    if (viewPinch) post({ type: 'uc:view-gesture', phase: 'end' });
    touchPoints.clear(); touchScroll = null; viewPinch = null; touchBlocked = false;
  }
  function startViewTouch(e) {
    if (e.pointerType !== 'touch') suppressTouchClick = false;
    if (!viewNavigation || e.pointerType !== 'touch') return false;
    touchPoints.set(e.pointerId, touchPoint(e));
    if (touchPoints.size === 1 && !touchBlocked) {
      suppressTouchClick = false;
      touchScroll = { target: e.target, x: e.screenX, y: e.screenY, lastX: e.screenX, lastY: e.screenY, active: false, remainders: new WeakMap() };
      return false;
    }
    finishGesture(true);
    suppressTouchClick = true; touchBlocked = true; touchScroll = null;
    if (touchPoints.size === 2) {
      var points = Array.from(touchPoints.values()), a = points[0], b = points[1];
      viewPinch = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) };
      post({ type: 'uc:view-gesture', phase: 'start', x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
    }
    try { e.target.setPointerCapture(e.pointerId); } catch { /* old or synthetic pointer */ }
    stopTouchEvent(e); return true;
  }
  function scrollViewElement(el, dx, dy, horizontal, vertical) {
    var remainder = touchScroll.remainders.get(el) || { x: 0, y: 0 };
    var wantedX = el.scrollLeft + (horizontal ? dx + remainder.x : 0);
    var wantedY = el.scrollTop + (vertical ? dy + remainder.y : 0);
    var x = Math.max(0, Math.min(el.scrollWidth - el.clientWidth, wantedX));
    var y = Math.max(0, Math.min(el.scrollHeight - el.clientHeight, wantedY));
    el.scrollTo({ left: x, top: y, behavior: 'instant' });
    // Engines may round scroll offsets to whole layout pixels. Keep the
    // fraction here; sending it to the host would pan the wrong surface.
    touchScroll.remainders.set(el, { x: horizontal ? x - el.scrollLeft : 0, y: vertical ? y - el.scrollTop : 0 });
    return { x: horizontal ? wantedX - x : dx, y: vertical ? wantedY - y : dy };
  }
  function scrollView(target, dx, dy) {
    // Honor nested HTML scroll containers before scrolling the document. Any
    // remaining distance pans the enlarged frame in the phone's outer stage.
    for (var el = target; el && el !== document.documentElement; el = el.parentElement) {
      var style = getComputedStyle(el);
      var rest = scrollViewElement(el, dx, dy, /auto|scroll/.test(style.overflowX), /auto|scroll/.test(style.overflowY));
      dx = rest.x; dy = rest.y;
    }
    var rest = scrollViewElement(document.scrollingElement || document.documentElement, dx, dy, true, true);
    dx = rest.x; dy = rest.y;
    if (Math.abs(dx) > 0.0001 || Math.abs(dy) > 0.0001) post({ type: 'uc:view-pan', dx: dx * viewScale, dy: dy * viewScale });
    scheduleBoxes();
  }
  function moveViewTouch(e) {
    if (!viewNavigation || !touchPoints.has(e.pointerId)) return false;
    touchPoints.set(e.pointerId, touchPoint(e));
    if (touchBlocked) {
      if (viewPinch && touchPoints.size === 2) {
        var points = Array.from(touchPoints.values()), a = points[0], b = points[1];
        post({ type: 'uc:view-gesture', phase: 'move', scale: Math.hypot(a.x - b.x, a.y - b.y) / viewPinch.distance,
          dx: (a.x + b.x) / 2 - viewPinch.x, dy: (a.y + b.y) / 2 - viewPinch.y });
      }
      stopTouchEvent(e); return true;
    }
    var scroll = touchScroll;
    if (!scroll || editing || (gesture && (gesture.kind !== 'press' || gesture.moving))) return false;
    if (!scroll.active && Math.hypot(e.screenX - scroll.x, e.screenY - scroll.y) <= 4) return false;
    if (!scroll.active) { finishGesture(true); scroll.active = true; suppressTouchClick = true; }
    scrollView(scroll.target, (scroll.lastX - e.screenX) / viewScale, (scroll.lastY - e.screenY) / viewScale);
    scroll.lastX = e.screenX; scroll.lastY = e.screenY;
    stopTouchEvent(e); return true;
  }
  function finishViewTouch(e) {
    if (!touchPoints.has(e.pointerId)) return false;
    var consumed = touchBlocked || (touchScroll && touchScroll.active);
    touchPoints.delete(e.pointerId);
    if (viewPinch) { post({ type: 'uc:view-gesture', phase: 'end' }); viewPinch = null; }
    if (touchPoints.size === 0) { touchScroll = null; touchBlocked = false; }
    if (consumed) stopTouchEvent(e);
    return consumed;
  }

  document.addEventListener('pointermove', function (e) {
    if (moveViewTouch(e)) return;
    if (gesture) {
      e.preventDefault(); e.stopPropagation();
      if (gesture.kind === 'resize') { doResize(e); return; }
      if (gesture.kind === 'press') {
        if (Math.hypot(e.clientX - gesture.x0, e.clientY - gesture.y0) > 4) beginDrag(e);
        return;
      }
      doDrag(e); return;
    }
    if (mode !== 'edit' || editing) return;
    hovered = selectable(e.target) ? e.target : null;
    scheduleBoxes();
  }, true);

  document.addEventListener('pointerdown', function (e) {
    if (startViewTouch(e)) return;
    if (mode !== 'edit' || e.button !== 0) return;
    var path = e.composedPath ? e.composedPath() : [e.target], first = path[0];
    if (editing && editing.el.contains(e.target)) return;
    if (editing) commitTextEdit();
    if (first && first.classList && first.classList.contains('handle') && first.getRootNode() === root) {
      startResize(first.getAttribute('data-dir'), e);
    } else if (selectable(e.target) || e.target === document.documentElement) startPress(e.target === document.documentElement ? document.body : e.target, e);
    else return;
    e.preventDefault(); e.stopPropagation();
    try { (first && first.setPointerCapture ? first : e.target).setPointerCapture(e.pointerId); } catch { /* synthetic or older pointer */ }
  }, true);
  document.addEventListener('pointerup', function (e) {
    if (finishViewTouch(e)) return;
    if (!gesture) return;
    // Include the release coordinates even if the browser coalesced the last move.
    if (gesture.kind === 'translate' || gesture.kind === 'marquee') doDrag(e);
    finishGesture(false);
    e.preventDefault(); e.stopPropagation();
  }, true);
  document.addEventListener('pointercancel', function () { finishGesture(true); endViewTouches(); }, true);
  window.addEventListener('blur', function () { finishGesture(true); endViewTouches(); });
  window.addEventListener('orientationchange', function () { finishGesture(true); endViewTouches(); });

  document.addEventListener('click', function (e) {
    if (viewNavigation && suppressTouchClick) { e.preventDefault(); e.stopPropagation(); return; }
    if (mode !== 'edit') return;
    if (editing && editing.el.contains(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  document.addEventListener('dblclick', function (e) {
    if (mode !== 'edit') return;
    if (editing && editing.el.contains(e.target)) return;
    if (!selectable(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    select(e.target);
    startTextEdit(e.target);
  }, true);

  document.addEventListener('keydown', function (e) {
    var meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === 'i' && !editing) { e.preventDefault(); post({ type: 'uc:toggle-mode' }); return; }
    if (editing) {
      if (e.key === 'Escape') { e.preventDefault(); finishTextEdit(true); }
      else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitTextEdit(); }
      return;
    }
    if (mode !== 'edit') return;
    if (meta && e.key.toLowerCase() === 'g') { e.preventDefault(); groupSelection(e.shiftKey); return; }
    if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (meta && e.key.toLowerCase() === 'y') { e.preventDefault(); redo(); return; }
    if (e.key === 'Escape') { if (gesture) { finishGesture(true); e.preventDefault(); return; } if (selected) { e.preventDefault(); deselect(); } return; }
    if (!selected) return;
    if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); removeSelected(); return; }
    if (e.key === 'Enter') {
      e.preventDefault();
      if (e.shiftKey) { if (selected.parentElement && selectable(selected.parentElement)) select(selected.parentElement); }
      else { var kids = elementChildren(selected); if (kids.length) select(kids[0]); else startTextEdit(selected); }
      return;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      var next = e.shiftKey ? selected.previousElementSibling : selected.nextElementSibling;
      while (next && isOurs(next)) next = e.shiftKey ? next.previousElementSibling : next.nextElementSibling;
      if (next) select(next);
      return;
    }
    var step = e.shiftKey ? 10 : 1;
    if (e.key === 'ArrowLeft') { e.preventDefault(); nudgeBy(-step, 0); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); nudgeBy(step, 0); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); nudgeBy(0, -step); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); nudgeBy(0, step); }
  }, true);

  document.addEventListener('focusout', function (e) {
    if (editing && e.target === editing.el) setTimeout(function () { if (editing && editing.el === e.target) commitTextEdit(); }, 0);
  }, true);

  var scrollTimer = null;
  window.addEventListener('scroll', function () {
    scheduleBoxes();
    if (scrollTimer) return;
    scrollTimer = setTimeout(function () { scrollTimer = null; post({ type: 'uc:scroll', x: window.scrollX, y: window.scrollY }); }, 120);
  }, { passive: true, capture: true });
  window.addEventListener('resize', function () { scheduleBoxes(); post({ type: 'uc:viewport', width: window.innerWidth, height: window.innerHeight }); });

  if (window.ResizeObserver) {
    var observer = new ResizeObserver(function () { scheduleBoxes(); });
    observer.observe(document.documentElement);
  }
  if (window.MutationObserver) {
    var mutations = new MutationObserver(function () { scheduleBoxes(); });
    mutations.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
  }

  // ---- shell bridge ---------------------------------------------------------------
  window.__eccUiCanvasExport = function () {
    return { html: exportHtml(), edits: edits.map(publicEdit) };
  };
  window.__eccUiCanvasHandle = function (msg) {
    msg = msg || {};
    if (typeof msg.type !== 'string' || msg.type.indexOf('uc:') !== 0) return;
    switch (msg.type) {
      case 'uc:set-mode':
        finishGesture(true);
        endViewTouches();
        if (editing) commitTextEdit();
        mode = msg.mode === 'interact' ? 'interact' : 'edit';
        if (mode === 'interact') { hovered = null; }
        document.documentElement.style.touchAction = mode === 'edit' || viewNavigation ? 'none' : originalTouchAction;
        updateBoxes();
        break;
      case 'uc:set-view-navigation':
        viewNavigation = msg.enabled === true;
        // touch-action is intersected only as far as the nearest scroll
        // container, so the root alone does not disable native nested pans.
        noSelectStyle.textContent = noSelectRules + (viewNavigation ? '*{touch-action:none!important}' : '');
        if (typeof msg.scale === 'number' && isFinite(msg.scale) && msg.scale > 0) viewScale = msg.scale;
        if (!viewNavigation) endViewTouches();
        document.documentElement.style.touchAction = mode === 'edit' || viewNavigation ? 'none' : originalTouchAction;
        break;
      case 'uc:restore': restore(msg); break;
      case 'uc:select': { var el = resolve(msg.selector); if (el) { select(el); try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch { /* older engines */ } } break; }
      case 'uc:deselect': deselect(); break;
      case 'uc:style': setStyle(msg.property, msg.value === undefined ? null : msg.value); break;
      case 'uc:group': groupSelection(false); break;
      case 'uc:ungroup': groupSelection(true); break;
      case 'uc:transform':
        if (typeof msg.scale === 'number' && isFinite(msg.scale) && msg.scale > 0 && msg.scale <= 100) transformSelection(0, 0, msg.scale, msg.scale, 0);
        else if (typeof msg.rotate === 'number' && isFinite(msg.rotate)) transformSelection(0, 0, 1, 1, msg.rotate);
        break;
      case 'uc:size': setSize(msg.width, msg.height); break;
      case 'uc:remove': removeSelected(); break;
      case 'uc:edit-text': if (selected) startTextEdit(selected); break;
      case 'uc:undo': undo(); break;
      case 'uc:redo': redo(); break;
      case 'uc:reset': resetAll(); break;
      case 'uc:forget':
        // The agent baked the current edits into the file: drop the log
        // without touching the DOM so nothing is replayed twice.
        edits = [];
        redoStack = [];
        postEdits();
        break;
      case 'uc:pause-animations':
        animationsPaused = Boolean(msg.paused);
        if (animationsPaused) document.head.appendChild(pauseStyle); else pauseStyle.remove();
        break;
      case 'uc:export':
        post({ type: 'uc:export', requestId: msg.requestId, html: exportHtml(), edits: edits.map(publicEdit) });
        break;
      case 'uc:scroll-to': window.scrollTo(msg.x || 0, msg.y || 0); break;
      default: break;
    }
  };

  if (viaParent) {
    window.addEventListener('message', function (event) {
      if (event.source !== window.parent) return;
      var data = event.data;
      if (!data || typeof data !== 'object' || data.source !== 'kairos-canvas-host' || !data.msg || typeof data.msg !== 'object') return;
      window.__eccUiCanvasHandle(data.msg);
    });
  }

  function announceReady() {
    attachHost();
    document.documentElement.style.touchAction = 'none';
    post({ type: 'uc:ready', title: document.title || '', viewport: { width: window.innerWidth, height: window.innerHeight }, scroll: { x: window.scrollX, y: window.scrollY } });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', announceReady);
  else announceReady();
})();
