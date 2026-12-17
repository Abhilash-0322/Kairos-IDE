// KAI-094 lane B: the pairing QR encoder (src/renderer/remote/qr.ts). Byte
// mode, level M, versions 1 to 10. The full-symbol vectors are matrices from
// macOS CoreImage's CIQRCodeGenerator (fixtures/qr-coreimage.json), so the
// placement, interleaving, masking, format and version bits, and mask choice
// are each checked against an independent encoder, not against this one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dataCodewords, encodeData, encodeQr, formatBits, interleave, qrSvgPath, QrError, reedSolomon, versionBits } from "../dist/renderer/remote/qr.js";

const coreImage = JSON.parse(readFileSync(new URL("./fixtures/qr-coreimage.json", import.meta.url), "utf8"));

const rowsOf = (code) => code.modules.map((row) => row.map((dark) => (dark ? "1" : "0")).join(""));

test("every CoreImage vector matches bit for bit, mask choice included (versions 1 to 10)", () => {
  const versions = new Set();
  for (const vector of coreImage.vectors) {
    const code = encodeQr(vector.text);
    versions.add(code.version);
    assert.equal(code.size, vector.rows.length, vector.text);
    assert.deepEqual(rowsOf(code), vector.rows, `${new TextEncoder().encode(vector.text).length} bytes`);
  }
  assert.deepEqual([...versions].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test("Reed-Solomon matches the published 1-M vector (Thonky, HELLO WORLD)", () => {
  const data = [32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(reedSolomon(data, 10), [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
});

test("format bits for level M and version bits for 7 to 10 match the ISO/IEC 18004 tables", () => {
  const formats = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];
  formats.forEach((bits, mask) => assert.equal(formatBits(mask).toString(2).padStart(15, "0"), bits, `mask ${mask}`));
  const versions = { 7: "000111110010010100", 8: "001000010110111100", 9: "001001101010011001", 10: "001010010011010011" };
  for (const [v, bits] of Object.entries(versions)) assert.equal(versionBits(Number(v)).toString(2).padStart(18, "0"), bits, `version ${v}`);
});

test("data codewords: mode, count, terminator, then alternating pad bytes", () => {
  assert.deepEqual(encodeData(new TextEncoder().encode("a"), 1), [0x40, 0x16, 0x10, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec]);
  // Version 10 uses a 16-bit byte count.
  assert.deepEqual(encodeData(new TextEncoder().encode("a"), 10).slice(0, 4), [0x40, 0x00, 0x16, 0x10]);
  assert.equal(interleave(encodeData(new TextEncoder().encode("a"), 10), 10).length, 346);
});

test("capacity boundaries pick the smallest version and refuse more than version 10 holds", () => {
  const bytes = (n) => "x".repeat(n);
  assert.equal(encodeQr(bytes(14)).version, 1);
  assert.equal(encodeQr(bytes(15)).version, 2);
  assert.equal(encodeQr(bytes(213)).version, 10);
  assert.throws(() => encodeQr(bytes(214)), QrError);
  assert.throws(() => encodeQr("a", { mask: 8 }), QrError);
  assert.equal(dataCodewords(10), 216);
  // Multi-byte UTF-8 counts bytes, not characters.
  assert.equal(encodeQr("✓".repeat(5)).version, 2);
});

test("a realistic pairing URL fits version 4, and the SVG path covers exactly the dark modules", () => {
  const code = encodeQr("https://mac.example-tailnet.ts.net:8443/pair#c=K7QM-2XRD");
  assert.equal(code.version, 4);
  const path = qrSvgPath(code, 4);
  let painted = 0;
  for (const m of path.matchAll(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g)) {
    assert.equal(m[3], m[4]);
    const [x, y, w] = [Number(m[1]) - 4, Number(m[2]) - 4, Number(m[3])];
    for (let i = 0; i < w; i += 1) assert.equal(code.modules[y][x + i], true);
    painted += w;
  }
  assert.equal(painted, code.modules.flat().filter(Boolean).length);
});
