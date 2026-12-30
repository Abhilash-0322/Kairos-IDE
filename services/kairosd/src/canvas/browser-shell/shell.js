// The browser canvas editor (KAI-119 decision D1, docs/modules/m19-canvas.md). kairosd serves it
// at /canvas/static/shell.js for the page at /canvas/b/<token>/ on 127.0.0.1; the page's CSP allows
// no inline script or style, so everything is built here with DOM calls and textContent only.
//
// The loop matches the desktop canvas panel: the mockup runs in an <iframe sandbox="allow-scripts">
// on a separate frame token; the editor in it talks to this page by postMessage (we accept only
// messages whose event.source is that frame's window). The page restores the canvas's draft
// (edits replayed with uc:restore after uc:ready, the viewport, and the note), autosaves it about
// 400 ms after each change, long-polls canvas.watch to reload when the agent rewrites the file or
// another surface saves a newer draft, and sends chat, Apply edits, and Save and Finish as
// canvas.upload chunks plus one canvas.feedback, as the desktop does. Build output:
// browser-shell.generated.ts (services/kairosd/scripts/gen-canvas-shell.mjs).
(() => {
  'use strict';

  var API = location.pathname + 'api/';
  var PAGE_BYTES = 147456;
  var UPLOAD_LIMIT = 8 * 1024 * 1024;
  var SAVE_DELAY_MS = 400;
  var WATCH_MS = 20000;
  var PRESETS = { mobile: [393, 852], desktop: [1440, 900], custom: [1280, 800] };

  // ---- state -----------------------------------------------------------------------------
  var session = null;
  var artifactSha = null;
  var frameReady = false;
  var replay = [];
  var mode = 'interact'; // as in the app: a mockup opens working, and Edit is a choice (KAI-334)
  var editor = { edits: [], canUndo: false, canRedo: false };
  var selection = null;
  var viewport = 'mobile';
  var draftSeen = 0;
  var lastSaved = 0;
  var adopted = null;
  var dirty = false;
  var saveTimer = null;
  var saving = false;
  var busy = false;
  var exports = new Map();
  var stopped = false;

  // ---- helpers ---------------------------------------------------------------------------
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) for (var name in attrs) if (Object.prototype.hasOwnProperty.call(attrs, name)) {
      if (name === 'text') node.textContent = attrs[name];
      else node.setAttribute(name, attrs[name]);
    }
    (children || []).forEach(function (child) { node.appendChild(child); });
    return node;
  }

  function uuidv7() {
    var bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    var ms = Date.now();
    for (var i = 5; i >= 0; i--) { bytes[i] = ms % 256; ms = Math.floor(ms / 256); }
    bytes[6] = (bytes[6] & 0x0f) | 0x70;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    var hex = Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }

  function api(op, body) {
    return fetch(API + op, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      cache: 'no-store',
      credentials: 'same-origin',
      referrerPolicy: 'no-referrer',
    }).then(function (res) {
      return res.json().catch(function () { return { ok: false, error: { code: 'E_INTERNAL', message: 'HTTP ' + res.status } }; });
    }).then(function (answer) {
      if (answer && answer.ok) return answer.body;
      var error = new Error((answer && answer.error && answer.error.message) || 'the canvas request failed');
      error.code = answer && answer.error && answer.error.code;
      throw error;
    });
  }

  function toBase64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }

  function sha256Hex(bytes) {
    return crypto.subtle.digest('SHA-256', bytes).then(function (digest) {
      return Array.from(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }

  function parseViewport(spec) {
    var text = String(spec || '').trim().toLowerCase();
    if (PRESETS[text]) return { preset: text, width: PRESETS[text][0], height: PRESETS[text][1] };
    var m = /^([0-9]{1,6})x([0-9]{1,6})$/.exec(text);
    if (!m) return null;
    var w = Number(m[1]), h = Number(m[2]);
    if (w < 100 || w > 20000 || h < 100 || h > 20000) return null;
    return { preset: 'custom', width: w, height: h };
  }

  // ---- the page ----------------------------------------------------------------------------
  var title = el('h1', { text: 'Canvas' });
  var presence = el('span', { class: 'presence', text: '' });
  var statusLine = el('span', { class: 'status', role: 'status', text: 'Loading…' });
  var viewportSelect = el('select', { 'aria-label': 'Viewport' }, ['mobile', 'desktop', 'custom'].map(function (v) { return el('option', { value: v, text: v[0].toUpperCase() + v.slice(1) }); }));
  var sizeInput = el('input', { type: 'text', class: 'size', 'aria-label': 'Custom size (WxH)', placeholder: '1280x800' });
  var modeButton = el('button', { type: 'button', 'aria-pressed': 'false', text: 'Interacting' });
  var undoButton = el('button', { type: 'button', text: 'Undo' });
  var redoButton = el('button', { type: 'button', text: 'Redo' });
  var removeButton = el('button', { type: 'button', text: 'Remove' });
  var resetButton = el('button', { type: 'button', text: 'Reset' });
  var frame = el('iframe', { sandbox: 'allow-scripts', referrerpolicy: 'no-referrer', title: 'Mockup' });
  var stage = el('div', { class: 'stage' }, [frame]);
  var chatLog = el('ol', { class: 'chat', 'aria-live': 'polite' });
  var pendingNote = el('p', { class: 'pending', text: '' });
  var note = el('textarea', { rows: '3', placeholder: 'Message the agent, or describe your edits…', 'aria-label': 'Message' });
  var sendButton = el('button', { type: 'button', text: 'Send' });
  var applyButton = el('button', { type: 'button', text: 'Apply edits' });
  var finishButton = el('button', { type: 'button', class: 'primary', text: 'Save and Finish' });
  var endButton = el('button', { type: 'button', class: 'danger', text: 'End' });

  var inspectorTitle = el('strong', { text: 'Selection tools' });
  var groupButton = el('button', { type: 'button', text: 'Group' });
  var ungroupButton = el('button', { type: 'button', text: 'Ungroup' });
  var inspectorFields = el('fieldset');
  var inspectorGrid = el('div', { class: 'inspector-grid' });
  var inspectorControls = [];
  function inspectorField(label, type, read, apply, min, max) {
    var input = el('input', { type: type, 'aria-label': label });
    if (type === 'number') { input.min = String(min); input.max = String(max); input.step = 'any'; }
    input.addEventListener('change', function () {
      if (type === 'number') {
        var n = Number(input.value);
        if (input.value === '' || !isFinite(n) || n < min || n > max) return;
        apply(n);
      } else apply(input.value);
      if (label === 'Scale %' || label === 'Rotate °') input.value = String(read());
    });
    inspectorControls.push({ input: input, read: read });
    inspectorGrid.appendChild(el('label', { text: label }, [input]));
  }
  function selectedStyle(property) {
    var row = selection && (selection.styles || []).find(function (style) { return style.property === property; });
    return row ? row.value : '';
  }
  function hexColor(value) {
    var rgb = value.match(/^rgba?\(\s*(\d+)[, ]+\s*(\d+)[, ]+\s*(\d+)/i);
    return /^#[0-9a-f]{6}$/i.test(value) ? value : rgb ? '#' + rgb.slice(1, 4).map(function (n) { return Math.min(255, Number(n)).toString(16).padStart(2, '0'); }).join('') : '#000000';
  }
  groupButton.addEventListener('click', function () { command({ type: 'uc:group' }); });
  ungroupButton.addEventListener('click', function () { command({ type: 'uc:ungroup' }); });
  inspectorField('Width', 'number', function () { return selection && selection.size ? selection.size.width : ''; }, function (n) { command({ type: 'uc:size', width: n }); }, 1, 20000);
  inspectorField('Height', 'number', function () { return selection && selection.size ? selection.size.height : ''; }, function (n) { command({ type: 'uc:size', height: n }); }, 1, 20000);
  inspectorField('Scale %', 'number', function () { return 100; }, function (n) { command({ type: 'uc:transform', scale: n / 100 }); }, 1, 10000);
  inspectorField('Rotate °', 'number', function () { return 0; }, function (n) { command({ type: 'uc:transform', rotate: n }); }, -360, 360);
  [['Text color', 'color'], ['Background color', 'background-color']].forEach(function (field) {
    inspectorField(field[0], 'color', function () { return hexColor(selectedStyle(field[1])); }, function (value) { command({ type: 'uc:style', property: field[1], value: value }); });
  });
  [['Font size', 'font-size'], ['Corner radius', 'border-radius'], ['Padding', 'padding'], ['Gap', 'gap']].forEach(function (field) {
    inspectorField(field[0], 'number', function () { return parseFloat(selectedStyle(field[1])) || ''; }, function (n) { command({ type: 'uc:style', property: field[1], value: n + 'px' }); }, field[1] === 'font-size' ? 1 : 0, 20000);
  });
  inspectorField('Opacity %', 'number', function () { return Math.round(Number(selectedStyle('opacity') || 1) * 100); }, function (n) { command({ type: 'uc:style', property: 'opacity', value: String(n / 100) }); }, 0, 100);
  ['width', 'height', 'font-weight', 'text-align', 'font-family', 'border', 'box-shadow', 'margin', 'line-height'].forEach(function (property) {
    inspectorField(property, 'text', function () { return selectedStyle(property); }, function (value) { command({ type: 'uc:style', property: property, value: value }); });
  });
  inspectorFields.appendChild(el('div', { class: 'actions' }, [groupButton, ungroupButton]));
  inspectorFields.appendChild(el('p', { text: 'Size fields scale the selection. CSS width and height resize its layout.' }));
  inspectorFields.appendChild(inspectorGrid);
  var inspector = el('section', { class: 'inspector', 'aria-label': 'Selection inspector' }, [inspectorTitle,
    el('p', { text: 'Click to select, then drag to move. Drag unselected space to box-select fully enclosed components.' }), inspectorFields]);

  document.body.appendChild(el('header', null, [title, presence, statusLine]));
  document.body.appendChild(el('nav', { class: 'toolbar', 'aria-label': 'Editor' }, [viewportSelect, sizeInput, modeButton, undoButton, redoButton, removeButton, resetButton]));
  document.body.appendChild(el('main', null, [stage, el('aside', null, [inspector, chatLog, pendingNote, note, el('div', { class: 'actions' }, [sendButton, applyButton, finishButton, endButton])])]));

  function setStatus(text) { statusLine.textContent = text; }

  function fit() {
    var spec = parseViewport(viewport) || parseViewport('mobile');
    var box = stage.getBoundingClientRect();
    if (spec.preset === 'desktop') {
      frame.style.width = Math.floor(box.width) + 'px';
      frame.style.height = Math.floor(box.height) + 'px';
      frame.style.transform = 'none';
      return;
    }
    var zoom = Math.max(0.05, Math.min(1, box.width / spec.width, box.height / spec.height));
    frame.style.width = spec.width + 'px';
    frame.style.height = spec.height + 'px';
    frame.style.transform = 'scale(' + zoom + ')';
  }

  function render() {
    var ended = session !== null && session.status === 'ended';
    if (session !== null) {
      title.textContent = session.title || session.file.split('/').pop();
      document.title = title.textContent + ' · Kairos canvas';
      var agent = session.agent_name || 'Agent';
      presence.textContent = { waiting: agent + ' not connected', listening: agent + ' listening', thinking: agent + ' is working…', typing: agent + ' is typing…', queued: 'queued for ' + agent, ended: 'session ended' }[session.presence] || '';
      chatLog.replaceChildren.apply(chatLog, session.chat.map(function (entry) {
        return el('li', { class: entry.role }, [el('span', { class: 'who', text: entry.role === 'agent' ? agent : 'You' }), el('span', { text: entry.text })]);
      }));
      chatLog.scrollTop = chatLog.scrollHeight;
    }
    var spec = parseViewport(viewport);
    viewportSelect.value = spec && spec.preset === 'custom' && viewport !== 'custom' ? 'custom' : (spec ? spec.preset : 'mobile');
    sizeInput.hidden = viewportSelect.value !== 'custom';
    if (spec && spec.preset === 'custom' && document.activeElement !== sizeInput) sizeInput.value = spec.width + 'x' + spec.height;
    modeButton.textContent = mode === 'edit' ? 'Editing' : 'Interacting';
    modeButton.setAttribute('aria-pressed', String(mode === 'edit'));
    inspectorTitle.textContent = selection ? ((selection.count || 1) > 1 ? selection.count + ' components' : selection.tag + ' ' + selection.selector) : 'Selection tools';
    inspectorFields.disabled = ended || !frameReady || mode !== 'edit' || !selection;
    groupButton.disabled = !selection || (selection.count || 1) < 2;
    ungroupButton.disabled = !selection || !selection.grouped;
    inspectorControls.forEach(function (control) { if (document.activeElement !== control.input) control.input.value = String(control.read()); });
    undoButton.disabled = ended || !frameReady || !editor.canUndo;
    redoButton.disabled = ended || !frameReady || !editor.canRedo;
    removeButton.disabled = ended || !frameReady || selection === null;
    resetButton.disabled = ended || !frameReady || editor.edits.length === 0;
    pendingNote.textContent = ended || editor.edits.length === 0 ? '' : editor.edits.length + ' edit' + (editor.edits.length === 1 ? '' : 's') + ' not yet sent';
    sendButton.disabled = ended || busy;
    applyButton.disabled = ended || busy || !frameReady || editor.edits.length === 0;
    finishButton.disabled = ended || busy || !frameReady;
    endButton.disabled = ended || busy;
    note.disabled = ended;
    fit();
  }

  // ---- the editor channel ----------------------------------------------------------------
  function command(msg) {
    if (frame.contentWindow) frame.contentWindow.postMessage({ source: 'kairos-canvas-host', msg: msg }, '*');
  }

  window.addEventListener('message', function (event) {
    if (event.source !== frame.contentWindow) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.source !== 'kairos-canvas' || !data.msg || typeof data.msg !== 'object') return;
    var msg = data.msg;
    switch (msg.type) {
      case 'uc:ready':
        frameReady = true;
        command({ type: 'uc:set-mode', mode: mode });
        if (replay.length > 0) command({ type: 'uc:restore', edits: replay });
        replay = [];
        break;
      case 'uc:edits': {
        var before = JSON.stringify(editor.edits);
        editor = { edits: Array.isArray(msg.edits) ? msg.edits : [], canUndo: Boolean(msg.canUndo), canRedo: Boolean(msg.canRedo) };
        var now = JSON.stringify(editor.edits);
        // Replaying an adopted draft is not a change of ours; anything after it is.
        if (adopted !== null && now === adopted) adopted = null;
        else if (now !== before) { adopted = null; scheduleSave(); }
        break;
      }
      case 'uc:selection': selection = msg.selection || null; break;
      case 'uc:status': if (typeof msg.text === 'string') setStatus(msg.text); break;
      case 'uc:toggle-mode': setMode(mode === 'edit' ? 'interact' : 'edit'); break;
      case 'uc:export': {
        var done = exports.get(String(msg.requestId));
        if (done) { exports.delete(String(msg.requestId)); done({ html: String(msg.html || ''), edits: Array.isArray(msg.edits) ? msg.edits : [] }); }
        break;
      }
      default: break;
    }
    render();
  });

  function setMode(next) {
    mode = next;
    command({ type: 'uc:set-mode', mode: mode });
    render();
  }

  function exportPage() {
    return new Promise(function (resolve, reject) {
      var id = uuidv7();
      var timer = setTimeout(function () { exports.delete(id); reject(new Error('the mockup did not answer the export')); }, 10000);
      exports.set(id, function (value) { clearTimeout(timer); resolve(value); });
      command({ type: 'uc:export', requestId: id });
    });
  }

  /** Reloads the mockup on a fresh frame token; `edits` are replayed once the editor is ready. */
  function loadFrame(edits) {
    frameReady = false;
    selection = null;
    replay = edits || [];
    return api('frame', {}).then(function (answer) {
      frame.src = answer.path;
    });
  }

  // ---- drafts ------------------------------------------------------------------------------
  function scheduleSave() {
    if (session === null || session.status === 'ended') return;
    dirty = true;
    if (saveTimer !== null) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveDraft, SAVE_DELAY_MS);
  }

  function saveDraft() {
    saveTimer = null;
    if (!dirty || saving || session === null || session.status === 'ended') return;
    dirty = false;
    saving = true;
    api('draft.put', { command_id: uuidv7(), edits: editor.edits, viewport: viewport, note: note.value, artifact_sha256: artifactSha, surface: 'browser' })
      .then(function (answer) { draftSeen = answer.draft.revision; lastSaved = answer.draft.revision; })
      .catch(function (error) { if (error.code !== 'E_REFUSED') setStatus('Draft not saved: ' + error.message); })
      .then(function () { saving = false; if (dirty) scheduleSave(); });
  }

  /** Takes another surface's newer draft unless this page has unsaved changes of its own. */
  function adoptDraft(draft, reload) {
    if (draft === null) { draftSeen = 0; return Promise.resolve(); }
    draftSeen = draft.revision;
    if (dirty || saving || draft.revision === lastSaved) return Promise.resolve();
    viewport = draft.viewport;
    adopted = JSON.stringify(draft.edits);
    if (document.activeElement !== note) note.value = draft.note;
    if (!reload) { replay = draft.edits; return Promise.resolve(); }
    return loadFrame(draft.edits);
  }

  // ---- sending -----------------------------------------------------------------------------
  function upload(exported) {
    var bytes = new TextEncoder().encode(JSON.stringify({ html: exported.html, edits: exported.edits }));
    if (bytes.length > UPLOAD_LIMIT) return Promise.reject(new Error('the edited page is larger than the 8 MB canvas upload limit'));
    var id = uuidv7();
    var count = Math.max(1, Math.ceil(bytes.length / PAGE_BYTES));
    var chain = Promise.resolve();
    for (var i = 0; i < count; i++) {
      (function (index) {
        chain = chain.then(function () {
          return api('upload', { upload_id: id, index: index, count: count, data_base64: toBase64(bytes.subarray(index * PAGE_BYTES, (index + 1) * PAGE_BYTES)) });
        });
      })(i);
    }
    return chain.then(function () { return sha256Hex(bytes); }).then(function (sha) { return { upload_id: id, sha256: sha, bytes: bytes.length }; });
  }

  function send(kind, label) {
    if (busy) return;
    var text = note.value.trim();
    if (kind === 'chat' && text === '') return;
    busy = true;
    setStatus(label + '…');
    render();
    var spec = parseViewport(viewport);
    var exported = null;
    var start = kind === 'chat' ? Promise.resolve() : exportPage().then(function (value) { exported = value; });
    start.then(function () { return exported === null ? null : upload(exported); }).then(function (up) {
      var item = { kind: kind };
      if (text !== '') item.text = text;
      if (exported !== null) item.edits = exported.edits;
      if (spec !== null) item.viewport = spec;
      var body = { command_id: uuidv7(), items: [item] };
      if (up !== null) body.upload = up;
      return api('feedback', body);
    }).then(function (answer) {
      session = answer.session;
      note.value = '';
      dirty = false;
      if (saveTimer !== null) { clearTimeout(saveTimer); saveTimer = null; }
      // The agent bakes applied edits into the file; drop the log so nothing is replayed twice.
      if (kind === 'edits') command({ type: 'uc:forget' });
      draftSeen = session.draft_revision || 0;
      if (kind === 'chat' && session.status !== 'ended') scheduleSave();
      setStatus(kind === 'finish' ? 'Saved and finished.' : kind === 'edits' ? 'Edits sent to the agent.' : 'Sent.');
    }).catch(function (error) {
      setStatus(label + ' failed: ' + error.message);
    }).then(function () { busy = false; render(); });
  }

  // ---- watch -------------------------------------------------------------------------------
  function watch() {
    if (stopped || session === null) return;
    var body = { revision: session.revision, draft_revision: draftSeen, wait_ms: WATCH_MS };
    if (artifactSha !== null) body.artifact_sha256 = artifactSha;
    api('watch', body).then(function (answer) {
      var next = answer.session;
      var fileChanged = answer.artifact && answer.artifact.sha256 !== artifactSha;
      var draftChanged = (next.draft_revision || 0) !== draftSeen;
      session = next;
      var work = Promise.resolve();
      if (fileChanged) {
        artifactSha = answer.artifact.sha256;
        setStatus('The agent updated the mockup; reloaded.');
        // Edits not yet handed to the agent come back on the new page.
        work = loadFrame(editor.edits);
      }
      if (draftChanged) {
        work = work.then(function () {
          return api('draft.get', {}).then(function (got) {
            return adoptDraft(got.draft, !fileChanged);
          });
        });
      }
      return work;
    }).catch(function (error) {
      setStatus('Connection to Kairos lost (' + error.message + '); retrying…');
      return new Promise(function (resolve) { setTimeout(resolve, 3000); });
    }).then(function () { render(); setTimeout(watch, 0); });
  }

  // ---- controls ----------------------------------------------------------------------------
  viewportSelect.addEventListener('change', function () {
    viewport = viewportSelect.value === 'custom' ? (parseViewport(sizeInput.value) ? sizeInput.value.trim().toLowerCase() : 'custom') : viewportSelect.value;
    scheduleSave();
    render();
  });
  sizeInput.addEventListener('change', function () {
    if (parseViewport(sizeInput.value)) { viewport = sizeInput.value.trim().toLowerCase(); scheduleSave(); render(); }
    else setStatus('Size must be WxH, each side 100 to 20,000.');
  });
  modeButton.addEventListener('click', function () { setMode(mode === 'edit' ? 'interact' : 'edit'); });
  undoButton.addEventListener('click', function () { command({ type: 'uc:undo' }); });
  redoButton.addEventListener('click', function () { command({ type: 'uc:redo' }); });
  removeButton.addEventListener('click', function () { command({ type: 'uc:remove' }); });
  resetButton.addEventListener('click', function () { command({ type: 'uc:reset' }); });
  note.addEventListener('input', scheduleSave);
  note.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send('chat', 'Sending'); } });
  sendButton.addEventListener('click', function () { send('chat', 'Sending'); });
  applyButton.addEventListener('click', function () { send('edits', 'Applying edits'); });
  finishButton.addEventListener('click', function () { send('finish', 'Saving and finishing'); });
  endButton.addEventListener('click', function () {
    busy = true;
    render();
    api('end', { command_id: uuidv7() }).then(function (answer) { session = answer.session; setStatus('Session ended.'); })
      .catch(function (error) { setStatus('End failed: ' + error.message); })
      .then(function () { busy = false; render(); });
  });
  window.addEventListener('resize', fit);
  window.addEventListener('pagehide', function () { if (saveTimer !== null) { clearTimeout(saveTimer); saveDraft(); } });

  // ---- start -------------------------------------------------------------------------------
  api('get', {}).then(function (answer) {
    session = answer.session;
    viewport = session.viewport;
    // One page read gives the whole file's SHA-256: the cursor for canvas.watch.
    return api('read', { offset: 0 }).then(function (page) { artifactSha = page.sha256; });
  }).then(function () {
    return api('draft.get', {});
  }).then(function (got) {
    return adoptDraft(got.draft, false);
  }).then(function () {
    return loadFrame(replay);
  }).then(function () {
    setStatus(session.status === 'ended' ? 'This session has ended.' : '');
    render();
    watch();
  }).catch(function (error) {
    stopped = true;
    setStatus('Could not open the canvas: ' + error.message);
    render();
  });
})();
