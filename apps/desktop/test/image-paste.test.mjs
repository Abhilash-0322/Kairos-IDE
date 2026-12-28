// KAI-348: clipboard image paste in task creation, chat mode, and terminal mode.
import assert from "node:assert/strict";
import { test } from "node:test";
import { clipboardImages, insertIntoLiveField, saveClipboardImages } from "../dist/renderer/file-drop/paste.js";
import { promptDropText, terminalDropText } from "../dist/renderer/file-drop/text.js";
import { tauriDrops } from "../dist/renderer/bridge/tauri.js";

function fakeFile(name, type, bytes) {
  return {
    name,
    type,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  };
}

function fakeItem(file, itemType = file.type) {
  return { kind: "file", type: itemType, getAsFile: () => file };
}

test("clipboardImages extracts screenshot PNGs from items without duplicating files", () => {
  const png = fakeFile("image.png", "image/png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  const got = clipboardImages({
    items: [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      fakeItem(png),
    ],
    files: [png],
    getData: () => "",
  });
  assert.equal(got.length, 1);
  assert.equal(got[0].mediaType, "image/png");
  assert.equal(got[0].file, png);
});

test("clipboardImages falls back to files and matches image extensions with empty mime", () => {
  const webp = fakeFile("clip.webp", "", new Uint8Array([1, 2, 3]));
  const txt = fakeFile("notes.txt", "text/plain", new Uint8Array([4, 5]));
  const got = clipboardImages({
    items: [],
    files: [txt, webp],
    getData: () => "",
  });
  assert.equal(got.length, 1);
  assert.equal(got[0].file.name, "clip.webp");
  assert.equal(got[0].mediaType, "");
});

test("clipboardImages intercepts Finder filename-only text, ignores rich text+image snippets and SVGs", () => {
  const shot = fakeFile("Screen Shot.png", "image/png", new Uint8Array([1]));
  const second = fakeFile("diagram.jpg", "image/jpeg", new Uint8Array([2]));
  assert.equal(
    clipboardImages({ items: [fakeItem(shot)], getData: (f) => (f === "text/plain" ? "Screen Shot.png" : "") }).length,
    1,
    "single Finder copy puts bare filename in text/plain",
  );
  assert.equal(
    clipboardImages({ items: [fakeItem(shot), fakeItem(second)], getData: () => "Screen Shot.png\ndiagram.jpg" }).length,
    2,
    "multi-file Finder copy lists filenames separated by newlines",
  );
  assert.equal(
    clipboardImages({ items: [fakeItem(shot)], getData: () => "Look at this paragraph with an image" }).length,
    0,
    "prose copied with an embedded image pastes as text",
  );
  const svg = fakeFile("icon.svg", "image/svg+xml", new Uint8Array([3]));
  assert.equal(clipboardImages({ items: [fakeItem(svg)], getData: () => "" }).length, 0, "SVG is never intercepted");
  assert.equal(clipboardImages(null).length, 0);
});

test("saveClipboardImages sends bytes sequentially and produces prompt/terminal drop text", async () => {
  const a = fakeFile("a.png", "image/png", new Uint8Array([1, 2]));
  const b = fakeFile("b.jpg", "image/jpeg", new Uint8Array([3, 4, 5]));
  const calls = [];
  const saved = await saveClipboardImages(
    clipboardImages({ items: [fakeItem(a), fakeItem(b)], getData: () => "" }),
    async (bytes, mediaType) => {
      calls.push({ bytes: [...bytes], mediaType });
      return { path: `/tmp/kairos-clipboard/pasted ${calls.length}.png`, name: `pasted ${calls.length}.png`, kind: "file", size: bytes.length };
    },
  );
  assert.deepEqual(calls, [
    { bytes: [1, 2], mediaType: "image/png" },
    { bytes: [3, 4, 5], mediaType: "image/jpeg" },
  ]);
  assert.equal(promptDropText(saved), '"/tmp/kairos-clipboard/pasted 1.png" "/tmp/kairos-clipboard/pasted 2.png"');
  assert.equal(terminalDropText(saved), "/tmp/kairos-clipboard/pasted\\ 1.png /tmp/kairos-clipboard/pasted\\ 2.png ");
});

test("insertIntoLiveField uses the live DOM value so concurrent typing is preserved", () => {
  const prevDoc = globalThis.document;
  const field = { isConnected: true, value: "hello world", selectionStart: 5, selectionEnd: 5, focus() {}, setSelectionRange() {} };
  globalThis.document = { activeElement: field };
  try {
    let next = "";
    insertIntoLiveField(field, "stale", (v) => { next = v; }, "/tmp/pasted.png");
    assert.equal(next, "hello /tmp/pasted.png world");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("tauriDrops.saveClipboardImage sends raw bytes and kairos-image-type header", async () => {
  const invoked = [];
  const core = {
    channel: () => ({ onmessage() {} }),
    invoke: async (cmd, args, options) => {
      invoked.push({ cmd, args, options });
      return { path: "/tmp/kairos-clipboard/pasted-1.png", name: "pasted-1.png", kind: "file", size: 4 };
    },
  };
  const drops = tauriDrops(core);
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
  const res = await drops.saveClipboardImage(bytes, "image/png");
  assert.equal(res.name, "pasted-1.png");
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0].cmd, "clipboard_image_save");
  assert.equal(invoked[0].args, bytes);
  assert.deepEqual(invoked[0].options, { headers: { "kairos-image-type": "image/png" } });

  await drops.saveClipboardImage(bytes);
  assert.deepEqual(invoked[1].options, { headers: {} });
});
