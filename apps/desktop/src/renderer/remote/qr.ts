// A small QR Code encoder for the pairing URL (KAI-094 strategy section 4.2).
// Byte mode only, error correction level M only, versions 1 to 10 (up to 213
// bytes, far more than `https://<mac>.<tailnet>.ts.net:8443/pair#c=XXXX-XXXX`
// needs). Written here instead of adding an npm package (strategy section 9).
// The steps follow ISO/IEC 18004: encode, split into blocks, Reed-Solomon,
// interleave, place, mask, then write format and version information.

export type QrCode = {
  version: number;
  /** The mask pattern 0 to 7 that was applied. */
  mask: number;
  size: number;
  /** modules[y][x]; true is dark. */
  modules: boolean[][];
};

export class QrError extends Error {}

export const QR_MAX_VERSION = 10;

/** Level M rows: [EC codewords per block, group 1 blocks, data per group 1 block, group 2 blocks, data per group 2 block]. */
const LEVEL_M: ReadonlyArray<readonly [number, number, number, number, number]> = [
  [0, 0, 0, 0, 0],
  [10, 1, 16, 0, 0],
  [16, 1, 28, 0, 0],
  [26, 1, 44, 0, 0],
  [18, 2, 32, 0, 0],
  [24, 2, 43, 0, 0],
  [16, 4, 27, 0, 0],
  [18, 4, 31, 0, 0],
  [22, 2, 38, 2, 39],
  [22, 3, 36, 2, 37],
  [26, 4, 43, 1, 44],
];

const ALIGNMENT: ReadonlyArray<readonly number[]> = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];

/** Level M's two format bits are 00 (L 01, Q 11, H 10). */
const LEVEL_M_BITS = 0b00;

export function dataCodewords(version: number): number {
  const [, g1, d1, g2, d2] = LEVEL_M[version]!;
  return g1 * d1 + g2 * d2;
}

/** Byte-mode character count width: 8 bits through version 9, 16 from version 10. */
function countBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

// ---- GF(256) and Reed-Solomon (primitive polynomial x^8+x^4+x^3+x^2+1) ----

const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) EXP[i] = EXP[i - 255]!;
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a]! + LOG[b]!]!;
}

/** The generator polynomial prod(x - a^i), i = 0..degree-1, highest power first without its leading 1. */
function generator(degree: number): Uint8Array {
  let poly = [1];
  for (let i = 0; i < degree; i += 1) {
    const next = new Array<number>(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j += 1) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, EXP[i]!);
    }
    poly = next;
  }
  return Uint8Array.from(poly.slice(1));
}

/** The Reed-Solomon remainder: `degree` error-correction codewords for `data`. */
export function reedSolomon(data: ArrayLike<number>, degree: number): number[] {
  const gen = generator(degree);
  const rem = new Array<number>(degree).fill(0);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem.shift()!;
    rem.push(0);
    for (let j = 0; j < degree; j += 1) rem[j] = rem[j]! ^ gfMul(gen[j]!, factor);
  }
  return rem;
}

// ---- Data codewords ----

/** Mode, count, bytes, terminator, and pad codewords for one version. */
export function encodeData(bytes: Uint8Array, version: number): number[] {
  const capacity = dataCodewords(version) * 8;
  const bits: number[] = [];
  const put = (value: number, width: number) => {
    for (let i = width - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits(version));
  for (const b of bytes) put(b, 8);
  if (bits.length > capacity) throw new QrError(`${bytes.length} bytes do not fit version ${version}`);
  put(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  const out: number[] = [];
  for (let i = 0; i < bits.length; i += 8) out.push(bits.slice(i, i + 8).reduce((acc, bit) => (acc << 1) | bit, 0));
  for (let pad = 0xec; out.length < capacity / 8; pad ^= 0xec ^ 0x11) out.push(pad);
  return out;
}

/** Splits data into blocks, adds each block's EC codewords, and interleaves both. */
export function interleave(data: number[], version: number): number[] {
  const [ec, g1, d1, g2, d2] = LEVEL_M[version]!;
  const blocks: number[][] = [];
  let at = 0;
  for (const [count, len] of [[g1, d1], [g2, d2]] as const) {
    for (let i = 0; i < count; i += 1) {
      blocks.push(data.slice(at, at + len));
      at += len;
    }
  }
  const ecBlocks = blocks.map((block) => reedSolomon(block, ec));
  const out: number[] = [];
  const longest = Math.max(d1, d2);
  for (let i = 0; i < longest; i += 1) for (const block of blocks) if (i < block.length) out.push(block[i]!);
  for (let i = 0; i < ec; i += 1) for (const block of ecBlocks) out.push(block[i]!);
  return out;
}

// ---- Matrix ----

export function formatBits(mask: number): number {
  const data = (LEVEL_M_BITS << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i += 1) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

export function versionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (version << 12) | rem;
}

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

class Grid {
  readonly version: number;
  readonly size: number;
  readonly dark: boolean[][];
  readonly reserved: boolean[][];
  constructor(version: number) {
    this.version = version;
    this.size = version * 4 + 17;
    this.dark = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
    this.reserved = Array.from({ length: this.size }, () => new Array<boolean>(this.size).fill(false));
  }
  fn(x: number, y: number, dark: boolean): void {
    this.dark[y]![x] = dark;
    this.reserved[y]![x] = true;
  }
}

function drawFunctionPatterns(g: Grid): void {
  const { size, version } = g;
  for (let i = 0; i < size; i += 1) {
    g.fn(6, i, i % 2 === 0);
    g.fn(i, 6, i % 2 === 0);
  }
  // Finder patterns with their light separators (a 9x9 area clipped to the symbol).
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        g.fn(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const centers = ALIGNMENT[version]!;
  const last = centers.length - 1;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      // The three corners that hold finder patterns get no alignment pattern.
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) g.fn(centers[i]! + dx, centers[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      }
    }
  }
  drawFormat(g, 0); // Reserves the format areas; the real bits are written after masking.
  if (version >= 7) {
    const bits = versionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((bits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      g.fn(a, b, bit);
      g.fn(b, a, bit);
    }
  }
}

function drawFormat(g: Grid, mask: number): void {
  const bits = formatBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1) === 1;
  const { size } = g;
  for (let i = 0; i <= 5; i += 1) g.fn(8, i, bit(i));
  g.fn(8, 7, bit(6));
  g.fn(8, 8, bit(7));
  g.fn(7, 8, bit(8));
  for (let i = 9; i < 15; i += 1) g.fn(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i += 1) g.fn(size - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i += 1) g.fn(8, size - 15 + i, bit(i));
  g.fn(8, size - 8, true); // The dark module.
}

/** The zigzag from the bottom-right corner, two columns at a time, skipping the vertical timing column. */
function placeCodewords(g: Grid, codewords: number[]): void {
  const { size } = g;
  let i = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let v = 0; v < size; v += 1) {
      const y = upward ? size - 1 - v : v;
      for (let j = 0; j < 2; j += 1) {
        const x = right - j;
        if (g.reserved[y]![x]) continue;
        // Remainder bits past the last codeword stay light.
        if (i < codewords.length * 8) g.dark[y]![x] = ((codewords[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i += 1;
      }
    }
  }
}

function applyMask(g: Grid, mask: number): void {
  const test = MASKS[mask]!;
  for (let y = 0; y < g.size; y += 1) {
    for (let x = 0; x < g.size; x += 1) if (!g.reserved[y]![x] && test(x, y)) g.dark[y]![x] = !g.dark[y]![x];
  }
}

/** ISO/IEC 18004 section 7.8.3 penalty rules N1 to N4 (3, 3, 40, 10). Lower is better. */
export function penalty(m: boolean[][]): number {
  const size = m.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i <= size; i += 1) {
      if (i < size && get(i) === get(i - 1)) {
        run += 1;
        continue;
      }
      if (run >= 5) score += 3 + (run - 5);
      run = 1;
    }
    // 1:1:3:1:1 finder-like runs with four light modules on either side.
    for (let i = 0; i + 11 <= size; i += 1) {
      const p = [1, 0, 1, 1, 1, 0, 1].every((v, k) => get(i + k) === (v === 1));
      const before = [0, 1, 2, 3].every((k) => !get(i + 7 + k));
      const pAfter = [1, 0, 1, 1, 1, 0, 1].every((v, k) => get(i + 4 + k) === (v === 1));
      const after = [0, 1, 2, 3].every((k) => !get(i + k));
      if (p && before) score += 40;
      if (pAfter && after) score += 40;
    }
  };
  for (let y = 0; y < size; y += 1) line((x) => m[y]![x]!);
  for (let x = 0; x < size; x += 1) line((y) => m[y]![x]!);
  for (let y = 0; y + 1 < size; y += 1) {
    for (let x = 0; x + 1 < size; x += 1) {
      const c = m[y]![x];
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
    }
  }
  let dark = 0;
  for (const row of m) for (const cell of row) if (cell) dark += 1;
  const total = size * size;
  score += 10 * Math.floor(Math.abs((dark * 100) / total - 50) / 5);
  return score;
}

/**
 * Encodes text (as UTF-8) at level M in the smallest version from 1 to 10.
 * Without `mask`, the mask with the lowest penalty wins (ties go to the lower number).
 */
export function encodeQr(text: string, options: { mask?: number; minVersion?: number } = {}): QrCode {
  const bytes = new TextEncoder().encode(text);
  let version = Math.max(1, options.minVersion ?? 1);
  while (version <= QR_MAX_VERSION && 4 + countBits(version) + bytes.length * 8 > dataCodewords(version) * 8) version += 1;
  if (version > QR_MAX_VERSION) throw new QrError(`${bytes.length} bytes exceed QR version ${QR_MAX_VERSION} at level M`);
  if (options.mask !== undefined && !(Number.isInteger(options.mask) && options.mask >= 0 && options.mask <= 7)) {
    throw new QrError(`mask ${options.mask} is not 0 to 7`);
  }
  const codewords = interleave(encodeData(bytes, version), version);
  const base = new Grid(version);
  drawFunctionPatterns(base);
  placeCodewords(base, codewords);
  const build = (mask: number): Grid => {
    const g = new Grid(version);
    for (let y = 0; y < g.size; y += 1) {
      g.dark[y] = base.dark[y]!.slice();
      g.reserved[y] = base.reserved[y]!.slice();
    }
    applyMask(g, mask);
    drawFormat(g, mask);
    return g;
  };
  let best: { mask: number; grid: Grid; score: number } | null = null;
  for (const mask of options.mask === undefined ? [0, 1, 2, 3, 4, 5, 6, 7] : [options.mask]) {
    const grid = build(mask);
    const score = penalty(grid.dark);
    if (best === null || score < best.score) best = { mask, grid, score };
  }
  return { version, mask: best!.mask, size: best!.grid.size, modules: best!.grid.dark };
}

/**
 * One SVG path for the dark modules, in module units, offset by `margin`
 * (the spec's quiet zone is 4). Runs of dark modules in a row share one
 * rectangle, so a version 4 code is a few hundred path commands.
 */
export function qrSvgPath(code: QrCode, margin = 4): string {
  const parts: string[] = [];
  for (let y = 0; y < code.size; y += 1) {
    let x = 0;
    while (x < code.size) {
      if (!code.modules[y]![x]) {
        x += 1;
        continue;
      }
      const start = x;
      while (x < code.size && code.modules[y]![x]) x += 1;
      parts.push(`M${start + margin} ${y + margin}h${x - start}v1h${start - x}z`);
    }
  }
  return parts.join("");
}
