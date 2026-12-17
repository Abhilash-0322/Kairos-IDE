// SGR generation from the engine's packed attribute words
// (common/buffer/Constants.ts at 6.0.0). Emits a full pen from a reset, so the
// result does not depend on the pen in force before it.
import type { AttrWords } from "./engine-probe.js";

const CM_MASK = 0x3000000;
const CM_P16 = 0x1000000;
const CM_P256 = 0x2000000;
const CM_RGB = 0x3000000;

const FG_INVERSE = 0x4000000;
const FG_BOLD = 0x8000000;
const FG_UNDERLINE = 0x10000000;
const FG_BLINK = 0x20000000;
const FG_INVISIBLE = 0x40000000;
const FG_STRIKETHROUGH = 0x80000000;
const BG_ITALIC = 0x4000000;
const BG_DIM = 0x8000000;
const BG_OVERLINE = 0x40000000;

function color(word: number, base: number, bright: number, extended: number): string[] {
  const mode = word & CM_MASK;
  if (mode === CM_P16) {
    const index = word & 0xff;
    return [String(index < 8 ? base + index : bright + (index - 8))];
  }
  if (mode === CM_P256) {
    return [`${extended};5;${word & 0xff}`];
  }
  if (mode === CM_RGB) {
    return [`${extended};2;${(word >>> 16) & 0xff};${(word >>> 8) & 0xff};${word & 0xff}`];
  }
  return [];
}

/** Returns `CSI 0 ; ... m` reproducing `attr` exactly. */
export function sgrFor(attr: AttrWords): string {
  const fg = attr.fg >>> 0;
  const bg = attr.bg >>> 0;
  const params: string[] = ["0"];
  if (fg & FG_BOLD) params.push("1");
  if (bg & BG_DIM) params.push("2");
  if (bg & BG_ITALIC) params.push("3");
  if (fg & FG_UNDERLINE) params.push(attr.underlineStyle > 1 ? `4:${attr.underlineStyle}` : "4");
  if (fg & FG_BLINK) params.push("5");
  if (fg & FG_INVERSE) params.push("7");
  if (fg & FG_INVISIBLE) params.push("8");
  if (fg & FG_STRIKETHROUGH) params.push("9");
  if (bg & BG_OVERLINE) params.push("53");
  params.push(...color(fg, 30, 90, 38));
  params.push(...color(bg, 40, 100, 48));
  if (attr.underlineColor !== -1) {
    const mode = attr.underlineColor & CM_MASK;
    if (mode === CM_RGB) {
      const c = attr.underlineColor;
      params.push(`58:2::${(c >>> 16) & 0xff}:${(c >>> 8) & 0xff}:${c & 0xff}`);
    } else if (mode === CM_P256 || mode === CM_P16) {
      params.push(`58:5:${attr.underlineColor & 0xff}`);
    }
  }
  return `\x1b[${params.join(";")}m`;
}

export function isDefaultAttr(attr: { fg: number; bg: number }): boolean {
  return (attr.fg >>> 0) === 0 && (attr.bg >>> 0) === 0;
}
