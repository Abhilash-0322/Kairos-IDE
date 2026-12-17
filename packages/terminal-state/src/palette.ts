// OSC 4, 10, 11, and 12 colour queries, answered from the session palette
// (M3 section 8). Headless xterm has no reply path for them.
import type { Palette } from "./types.js";

const HEX = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i;

function cubeAndRamp(index: number): string {
  if (index < 232) {
    const steps = [0, 95, 135, 175, 215, 255];
    const i = index - 16;
    const r = steps[Math.floor(i / 36)] as number;
    const g = steps[Math.floor(i / 6) % 6] as number;
    const b = steps[i % 6] as number;
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  }
  const v = 8 + (index - 232) * 10;
  const h = v.toString(16).padStart(2, "0");
  return `#${h}${h}${h}`;
}

/** `#rrggbb` to xterm's `rgb:rrrr/gggg/bbbb` reply form. */
function xRgb(hex: string): string {
  const match = HEX.exec(hex);
  if (!match) {
    return "rgb:0000/0000/0000";
  }
  return `rgb:${[match[1], match[2], match[3]].map((part) => `${part}${part}`.toLowerCase()).join("/")}`;
}

/** Parses an XParseColor-style spec into `#rrggbb`, or null. */
function parseSpec(spec: string): string | null {
  const hex = HEX.exec(spec);
  if (hex) {
    return spec.toLowerCase();
  }
  const rgb = /^rgb:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})$/i.exec(spec);
  if (rgb) {
    const scale = (part: string): string => {
      const value = parseInt(part, 16) / (16 ** part.length - 1);
      return Math.round(value * 255).toString(16).padStart(2, "0");
    };
    return `#${scale(rgb[1] as string)}${scale(rgb[2] as string)}${scale(rgb[3] as string)}`;
  }
  return null;
}

export function validatePalette(palette: Palette): void {
  const all = [palette.fg, palette.bg, palette.cursor, ...palette.ansi];
  if (palette.ansi.length !== 16 || !all.every((value) => HEX.test(value))) {
    throw new Error("palette must hold fg, bg, cursor, and 16 ansi entries as #rrggbb");
  }
}

const ST = "\x1b\\";

export class SessionPalette {
  private readonly _base: Palette;
  private _fg: string;
  private _bg: string;
  private _cursor: string;
  private readonly _indexed = new Map<number, string>();
  /** True once the application set a colour; reported as `palette_set`. */
  changed = false;

  constructor(palette: Palette) {
    validatePalette(palette);
    this._base = { ...palette, ansi: [...palette.ansi] };
    this._fg = palette.fg;
    this._bg = palette.bg;
    this._cursor = palette.cursor;
  }

  private _index(i: number): string {
    return this._indexed.get(i) ?? (i < 16 ? (this._base.ansi[i] as string) : cubeAndRamp(i));
  }

  /** OSC 4. Returns the reply text (possibly empty) and whether a query was present. */
  osc4(data: string): { reply: string; query: boolean } {
    const parts = data.split(";");
    let reply = "";
    let query = false;
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const index = Number(parts[i]);
      const spec = parts[i + 1] as string;
      if (!Number.isInteger(index) || index < 0 || index > 255) {
        continue;
      }
      if (spec === "?") {
        query = true;
        reply += `\x1b]4;${index};${xRgb(this._index(index))}${ST}`;
      } else {
        const parsed = parseSpec(spec);
        if (parsed) {
          this._indexed.set(index, parsed);
          this.changed = true;
        }
      }
    }
    return { reply, query };
  }

  /** OSC 10, 11, 12: each slot after the first addresses the next number. */
  oscDynamic(start: number, data: string): { reply: string; query: boolean } {
    let reply = "";
    let query = false;
    data.split(";").forEach((spec, offset) => {
      const ident = start + offset;
      if (ident < 10 || ident > 12) {
        return;
      }
      if (spec === "?") {
        query = true;
        const value = ident === 10 ? this._fg : ident === 11 ? this._bg : this._cursor;
        reply += `\x1b]${ident};${xRgb(value)}${ST}`;
        return;
      }
      const parsed = parseSpec(spec);
      if (parsed) {
        if (ident === 10) this._fg = parsed;
        else if (ident === 11) this._bg = parsed;
        else this._cursor = parsed;
        this.changed = true;
      }
    });
    return { reply, query };
  }

  /** OSC 104 and 110 to 112 restore the base colours. */
  reset(ident: number, data: string): void {
    if (ident === 104) {
      if (data === "") {
        this._indexed.clear();
      } else {
        for (const part of data.split(";")) {
          this._indexed.delete(Number(part));
        }
      }
    } else if (ident === 110) {
      this._fg = this._base.fg;
    } else if (ident === 111) {
      this._bg = this._base.bg;
    } else if (ident === 112) {
      this._cursor = this._base.cursor;
    }
  }
}
