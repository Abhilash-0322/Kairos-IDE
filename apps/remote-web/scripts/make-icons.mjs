// Rasterizes public/icons/icon.svg's design to the PNG sizes the manifest
// and iOS need, with Node built-ins only (zlib for PNG). Run after changing
// the design: `pnpm --filter @kairos/remote-web run icons`. The PNGs are
// committed, so builds never run this.
import { writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const BG = [0x1e, 0x1f, 0x24];
const RING = [0x4f, 0x8e, 0xf7];
const HAND = [0xd7, 0xd8, 0xdd];

function crc32(bytes) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let k = 0; k < 8; k += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "ascii");
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function png(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
  header[8] = 8; header[9] = 6; header[10] = 0; header[11] = 0; header[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const distToSegment = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

/** The 512-unit design; `full` fills the square (maskable), otherwise a rounded square with transparent corners. */
function sample(x, y, full) {
  const r = 112;
  if (!full) {
    const cx = Math.max(r, Math.min(512 - r, x)), cy = Math.max(r, Math.min(512 - r, y));
    if (Math.hypot(x - cx, y - cy) > r) return null;
  }
  // Maskable icons keep the art inside the central 80% safe zone.
  const s = full ? 0.78 : 1;
  const ux = 256 + (x - 256) / s, uy = 256 + (y - 256) / s;
  if (distToSegment(ux, uy, 256, 150, 256, 256) <= 18 || distToSegment(ux, uy, 256, 256, 326, 308) <= 18) return HAND;
  if (Math.abs(Math.hypot(ux - 256, uy - 256) - 150) <= 18) return RING;
  return BG;
}

function render(size, full) {
  const rgba = Buffer.alloc(size * size * 4);
  const n = 4; // 4x4 supersampling for smooth edges.
  for (let py = 0; py < size; py += 1) for (let px = 0; px < size; px += 1) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let sy = 0; sy < n; sy += 1) for (let sx = 0; sx < n; sx += 1) {
      const c = sample(((px + (sx + 0.5) / n) / size) * 512, ((py + (sy + 0.5) / n) / size) * 512, full);
      if (c === null) continue;
      r += c[0]; g += c[1]; b += c[2]; a += 1;
    }
    const i = (py * size + px) * 4;
    if (a > 0) { rgba[i] = Math.round(r / a); rgba[i + 1] = Math.round(g / a); rgba[i + 2] = Math.round(b / a); }
    rgba[i + 3] = Math.round((a / (n * n)) * 255);
  }
  return png(size, rgba);
}

const out = new URL("../public/icons/", import.meta.url);
writeFileSync(new URL("icon-192.png", out), render(192, false));
writeFileSync(new URL("icon-512.png", out), render(512, false));
writeFileSync(new URL("icon-maskable-512.png", out), render(512, true));
// iOS draws its own rounded mask and shows transparency as black: fill the square.
writeFileSync(new URL("apple-touch-icon.png", out), render(180, true));
console.log("icons written to public/icons/");
