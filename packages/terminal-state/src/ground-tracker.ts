// Byte-level mirror of xterm's UTF-8 decoder (common/input/TextDecoder.ts) and
// VT500 transition table (common/parser/EscapeSequenceParser.ts) at 6.0.0.
// It records the bytes since the parser last stood in GROUND: the "carry" a
// snapshot appends so a client parser resumes exactly where the model's stands
// (M3 section 5.2, KAI-007 R4).
//
// Control bytes the parser executes inside ESC and CSI states (for example a
// line feed inside `ESC [ 1 \n 2 m`) already acted on the model's grid, so they
// are left out of the carry; replaying them would apply them twice.

export const ParserState = {
  GROUND: 0,
  ESCAPE: 1,
  ESCAPE_INTERMEDIATE: 2,
  CSI_ENTRY: 3,
  CSI_PARAM: 4,
  CSI_INTERMEDIATE: 5,
  CSI_IGNORE: 6,
  SOS_PM_APC_STRING: 7,
  OSC_STRING: 8,
  DCS_ENTRY: 9,
  DCS_PARAM: 10,
  DCS_IGNORE: 11,
  DCS_INTERMEDIATE: 12,
  DCS_PASSTHROUGH: 13,
} as const;
export type ParserState = (typeof ParserState)[keyof typeof ParserState];

const Action = {
  IGNORE: 0,
  ERROR: 1,
  PRINT: 2,
  EXECUTE: 3,
  OSC_START: 4,
  OSC_PUT: 5,
  OSC_END: 6,
  CSI_DISPATCH: 7,
  PARAM: 8,
  COLLECT: 9,
  ESC_DISPATCH: 10,
  CLEAR: 11,
  DCS_HOOK: 12,
  DCS_PUT: 13,
  DCS_UNHOOK: 14,
} as const;
type Action = (typeof Action)[keyof typeof Action];

const NON_ASCII_PRINTABLE = 0xa0;
const STATES = 14;

// table[state * 256 + code] = action << 4 | next state
const TABLE = (() => {
  const table = new Uint8Array(STATES * 256).fill((Action.ERROR << 4) | ParserState.GROUND);
  const add = (codes: number[], state: number, action: Action, next: ParserState): void => {
    for (const code of codes) {
      table[state * 256 + code] = (action << 4) | next;
    }
  };
  const r = (start: number, end: number): number[] => Array.from({ length: end - start }, (_, i) => start + i);
  const PRINTABLES = r(0x20, 0x7f);
  const EXECUTABLES = [...r(0x00, 0x18), 0x19, ...r(0x1c, 0x20)];
  const S = ParserState;

  add(PRINTABLES, S.GROUND, Action.PRINT, S.GROUND);
  for (let state = 0; state < STATES; state++) {
    add([0x18, 0x1a, 0x99, 0x9a], state, Action.EXECUTE, S.GROUND);
    add(r(0x80, 0x90), state, Action.EXECUTE, S.GROUND);
    add(r(0x90, 0x98), state, Action.EXECUTE, S.GROUND);
    add([0x9c], state, Action.IGNORE, S.GROUND);
    add([0x1b], state, Action.CLEAR, S.ESCAPE);
    add([0x9d], state, Action.OSC_START, S.OSC_STRING);
    add([0x98, 0x9e, 0x9f], state, Action.IGNORE, S.SOS_PM_APC_STRING);
    add([0x9b], state, Action.CLEAR, S.CSI_ENTRY);
    add([0x90], state, Action.CLEAR, S.DCS_ENTRY);
  }
  add(EXECUTABLES, S.GROUND, Action.EXECUTE, S.GROUND);
  add(EXECUTABLES, S.ESCAPE, Action.EXECUTE, S.ESCAPE);
  add([0x7f], S.ESCAPE, Action.IGNORE, S.ESCAPE);
  add(EXECUTABLES, S.OSC_STRING, Action.IGNORE, S.OSC_STRING);
  add(EXECUTABLES, S.CSI_ENTRY, Action.EXECUTE, S.CSI_ENTRY);
  add([0x7f], S.CSI_ENTRY, Action.IGNORE, S.CSI_ENTRY);
  add(EXECUTABLES, S.CSI_PARAM, Action.EXECUTE, S.CSI_PARAM);
  add([0x7f], S.CSI_PARAM, Action.IGNORE, S.CSI_PARAM);
  add(EXECUTABLES, S.CSI_IGNORE, Action.EXECUTE, S.CSI_IGNORE);
  add(EXECUTABLES, S.CSI_INTERMEDIATE, Action.EXECUTE, S.CSI_INTERMEDIATE);
  add([0x7f], S.CSI_INTERMEDIATE, Action.IGNORE, S.CSI_INTERMEDIATE);
  add(EXECUTABLES, S.ESCAPE_INTERMEDIATE, Action.EXECUTE, S.ESCAPE_INTERMEDIATE);
  add([0x7f], S.ESCAPE_INTERMEDIATE, Action.IGNORE, S.ESCAPE_INTERMEDIATE);
  add([0x5d], S.ESCAPE, Action.OSC_START, S.OSC_STRING);
  add(PRINTABLES, S.OSC_STRING, Action.OSC_PUT, S.OSC_STRING);
  add([0x7f], S.OSC_STRING, Action.OSC_PUT, S.OSC_STRING);
  add([0x9c, 0x1b, 0x18, 0x1a, 0x07], S.OSC_STRING, Action.OSC_END, S.GROUND);
  add(r(0x1c, 0x20), S.OSC_STRING, Action.IGNORE, S.OSC_STRING);
  add([0x58, 0x5e, 0x5f], S.ESCAPE, Action.IGNORE, S.SOS_PM_APC_STRING);
  add(PRINTABLES, S.SOS_PM_APC_STRING, Action.IGNORE, S.SOS_PM_APC_STRING);
  add(EXECUTABLES, S.SOS_PM_APC_STRING, Action.IGNORE, S.SOS_PM_APC_STRING);
  add([0x9c], S.SOS_PM_APC_STRING, Action.IGNORE, S.GROUND);
  add([0x7f], S.SOS_PM_APC_STRING, Action.IGNORE, S.SOS_PM_APC_STRING);
  add([0x5b], S.ESCAPE, Action.CLEAR, S.CSI_ENTRY);
  add(r(0x40, 0x7f), S.CSI_ENTRY, Action.CSI_DISPATCH, S.GROUND);
  add(r(0x30, 0x3c), S.CSI_ENTRY, Action.PARAM, S.CSI_PARAM);
  add([0x3c, 0x3d, 0x3e, 0x3f], S.CSI_ENTRY, Action.COLLECT, S.CSI_PARAM);
  add(r(0x30, 0x3c), S.CSI_PARAM, Action.PARAM, S.CSI_PARAM);
  add(r(0x40, 0x7f), S.CSI_PARAM, Action.CSI_DISPATCH, S.GROUND);
  add([0x3c, 0x3d, 0x3e, 0x3f], S.CSI_PARAM, Action.IGNORE, S.CSI_IGNORE);
  add(r(0x20, 0x40), S.CSI_IGNORE, Action.IGNORE, S.CSI_IGNORE);
  add([0x7f], S.CSI_IGNORE, Action.IGNORE, S.CSI_IGNORE);
  add(r(0x40, 0x7f), S.CSI_IGNORE, Action.IGNORE, S.GROUND);
  add(r(0x20, 0x30), S.CSI_ENTRY, Action.COLLECT, S.CSI_INTERMEDIATE);
  add(r(0x20, 0x30), S.CSI_INTERMEDIATE, Action.COLLECT, S.CSI_INTERMEDIATE);
  add(r(0x30, 0x40), S.CSI_INTERMEDIATE, Action.IGNORE, S.CSI_IGNORE);
  add(r(0x40, 0x7f), S.CSI_INTERMEDIATE, Action.CSI_DISPATCH, S.GROUND);
  add(r(0x20, 0x30), S.CSI_PARAM, Action.COLLECT, S.CSI_INTERMEDIATE);
  add(r(0x20, 0x30), S.ESCAPE, Action.COLLECT, S.ESCAPE_INTERMEDIATE);
  add(r(0x20, 0x30), S.ESCAPE_INTERMEDIATE, Action.COLLECT, S.ESCAPE_INTERMEDIATE);
  add(r(0x30, 0x7f), S.ESCAPE_INTERMEDIATE, Action.ESC_DISPATCH, S.GROUND);
  add(r(0x30, 0x50), S.ESCAPE, Action.ESC_DISPATCH, S.GROUND);
  add(r(0x51, 0x58), S.ESCAPE, Action.ESC_DISPATCH, S.GROUND);
  add([0x59, 0x5a, 0x5c], S.ESCAPE, Action.ESC_DISPATCH, S.GROUND);
  add(r(0x60, 0x7f), S.ESCAPE, Action.ESC_DISPATCH, S.GROUND);
  add([0x50], S.ESCAPE, Action.CLEAR, S.DCS_ENTRY);
  add(EXECUTABLES, S.DCS_ENTRY, Action.IGNORE, S.DCS_ENTRY);
  add([0x7f], S.DCS_ENTRY, Action.IGNORE, S.DCS_ENTRY);
  add(r(0x1c, 0x20), S.DCS_ENTRY, Action.IGNORE, S.DCS_ENTRY);
  add(r(0x20, 0x30), S.DCS_ENTRY, Action.COLLECT, S.DCS_INTERMEDIATE);
  add(r(0x30, 0x3c), S.DCS_ENTRY, Action.PARAM, S.DCS_PARAM);
  add([0x3c, 0x3d, 0x3e, 0x3f], S.DCS_ENTRY, Action.COLLECT, S.DCS_PARAM);
  add(EXECUTABLES, S.DCS_IGNORE, Action.IGNORE, S.DCS_IGNORE);
  add(r(0x20, 0x80), S.DCS_IGNORE, Action.IGNORE, S.DCS_IGNORE);
  add(r(0x1c, 0x20), S.DCS_IGNORE, Action.IGNORE, S.DCS_IGNORE);
  add(EXECUTABLES, S.DCS_PARAM, Action.IGNORE, S.DCS_PARAM);
  add([0x7f], S.DCS_PARAM, Action.IGNORE, S.DCS_PARAM);
  add(r(0x1c, 0x20), S.DCS_PARAM, Action.IGNORE, S.DCS_PARAM);
  add(r(0x30, 0x3c), S.DCS_PARAM, Action.PARAM, S.DCS_PARAM);
  add([0x3c, 0x3d, 0x3e, 0x3f], S.DCS_PARAM, Action.IGNORE, S.DCS_IGNORE);
  add(r(0x20, 0x30), S.DCS_PARAM, Action.COLLECT, S.DCS_INTERMEDIATE);
  add(EXECUTABLES, S.DCS_INTERMEDIATE, Action.IGNORE, S.DCS_INTERMEDIATE);
  add([0x7f], S.DCS_INTERMEDIATE, Action.IGNORE, S.DCS_INTERMEDIATE);
  add(r(0x1c, 0x20), S.DCS_INTERMEDIATE, Action.IGNORE, S.DCS_INTERMEDIATE);
  add(r(0x20, 0x30), S.DCS_INTERMEDIATE, Action.COLLECT, S.DCS_INTERMEDIATE);
  add(r(0x30, 0x40), S.DCS_INTERMEDIATE, Action.IGNORE, S.DCS_IGNORE);
  add(r(0x40, 0x7f), S.DCS_INTERMEDIATE, Action.DCS_HOOK, S.DCS_PASSTHROUGH);
  add(r(0x40, 0x7f), S.DCS_PARAM, Action.DCS_HOOK, S.DCS_PASSTHROUGH);
  add(r(0x40, 0x7f), S.DCS_ENTRY, Action.DCS_HOOK, S.DCS_PASSTHROUGH);
  add(EXECUTABLES, S.DCS_PASSTHROUGH, Action.DCS_PUT, S.DCS_PASSTHROUGH);
  add(PRINTABLES, S.DCS_PASSTHROUGH, Action.DCS_PUT, S.DCS_PASSTHROUGH);
  add([0x7f], S.DCS_PASSTHROUGH, Action.IGNORE, S.DCS_PASSTHROUGH);
  add([0x1b, 0x9c, 0x18, 0x1a], S.DCS_PASSTHROUGH, Action.DCS_UNHOOK, S.GROUND);
  add([NON_ASCII_PRINTABLE], S.GROUND, Action.PRINT, S.GROUND);
  add([NON_ASCII_PRINTABLE], S.OSC_STRING, Action.OSC_PUT, S.OSC_STRING);
  add([NON_ASCII_PRINTABLE], S.CSI_IGNORE, Action.IGNORE, S.CSI_IGNORE);
  add([NON_ASCII_PRINTABLE], S.DCS_IGNORE, Action.IGNORE, S.DCS_IGNORE);
  add([NON_ASCII_PRINTABLE], S.DCS_PASSTHROUGH, Action.DCS_PUT, S.DCS_PASSTHROUGH);
  return table;
})();

const INTRODUCERS = new Set([0x1b, 0x90, 0x98, 0x9b, 0x9d, 0x9e, 0x9f]);

/** States where an EXECUTE acts immediately and must not be replayed. */
function executesInPlace(state: ParserState): boolean {
  return (
    state === ParserState.ESCAPE ||
    state === ParserState.ESCAPE_INTERMEDIATE ||
    state === ParserState.CSI_ENTRY ||
    state === ParserState.CSI_PARAM ||
    state === ParserState.CSI_INTERMEDIATE ||
    state === ParserState.CSI_IGNORE
  );
}

/** InputHandler decodes each write in slices of this many bytes (InputHandler.ts at 6.0.0). */
const MAX_PARSEBUFFER_LENGTH = 131072;

function utf8(cp: number): number[] {
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
}

/**
 * Verbatim port of xterm 6.0.0's Utf8ToUtf32.decode (common/input/TextDecoder.ts),
 * including its quirk: the interim loop stops at a held continuation byte
 * whose payload is zero (0x80), so a sequence like ZWJ (E2 80 8D) split after
 * its 0x80 byte is decoded wrongly or dropped (KAI-007 finding F2). The model
 * engine behaves this way, so the tracker must too.
 */
class Utf8Decoder {
  readonly interim = new Uint8Array(3);

  decode(input: Uint8Array, out: number[]): void {
    const length = input.length;
    if (!length) return;
    let byte1: number;
    let byte2: number;
    let byte3: number;
    let byte4: number;
    let codepoint = 0;
    let startPos = 0;
    const interim = this.interim;
    if (interim[0]) {
      let discardInterim = false;
      let cp = interim[0] as number;
      cp &= (cp & 0xe0) === 0xc0 ? 0x1f : (cp & 0xf0) === 0xe0 ? 0x0f : 0x07;
      let pos = 0;
      let tmp: number;
      while ((tmp = (interim[++pos] ?? 0) & 0x3f) && pos < 4) {
        cp <<= 6;
        cp |= tmp;
      }
      const type = ((interim[0] as number) & 0xe0) === 0xc0 ? 2 : ((interim[0] as number) & 0xf0) === 0xe0 ? 3 : 4;
      const missing = type - pos;
      while (startPos < missing) {
        if (startPos >= length) return;
        tmp = input[startPos++] as number;
        if ((tmp & 0xc0) !== 0x80) {
          startPos--;
          discardInterim = true;
          break;
        } else {
          if (pos < 3) interim[pos] = tmp; // typed-array writes past the end are ignored
          pos++;
          cp <<= 6;
          cp |= tmp & 0x3f;
        }
      }
      if (!discardInterim) {
        if (type === 2) {
          if (cp < 0x80) startPos--;
          else out.push(cp);
        } else if (type === 3) {
          if (!(cp < 0x0800 || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0xfeff)) out.push(cp);
        } else if (!(cp < 0x010000 || cp > 0x10ffff)) {
          out.push(cp);
        }
      }
      interim.fill(0);
    }
    let i = startPos;
    while (i < length) {
      byte1 = input[i++] as number;
      if (byte1 < 0x80) {
        out.push(byte1);
      } else if ((byte1 & 0xe0) === 0xc0) {
        if (i >= length) {
          interim[0] = byte1;
          return;
        }
        byte2 = input[i++] as number;
        if ((byte2 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        codepoint = ((byte1 & 0x1f) << 6) | (byte2 & 0x3f);
        if (codepoint < 0x80) {
          i--;
          continue;
        }
        out.push(codepoint);
      } else if ((byte1 & 0xf0) === 0xe0) {
        if (i >= length) {
          interim[0] = byte1;
          return;
        }
        byte2 = input[i++] as number;
        if ((byte2 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        if (i >= length) {
          interim[0] = byte1;
          interim[1] = byte2;
          return;
        }
        byte3 = input[i++] as number;
        if ((byte3 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        codepoint = ((byte1 & 0x0f) << 12) | ((byte2 & 0x3f) << 6) | (byte3 & 0x3f);
        if (codepoint < 0x0800 || (codepoint >= 0xd800 && codepoint <= 0xdfff) || codepoint === 0xfeff) {
          continue;
        }
        out.push(codepoint);
      } else if ((byte1 & 0xf8) === 0xf0) {
        if (i >= length) {
          interim[0] = byte1;
          return;
        }
        byte2 = input[i++] as number;
        if ((byte2 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        if (i >= length) {
          interim[0] = byte1;
          interim[1] = byte2;
          return;
        }
        byte3 = input[i++] as number;
        if ((byte3 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        if (i >= length) {
          interim[0] = byte1;
          interim[1] = byte2;
          interim[2] = byte3;
          return;
        }
        byte4 = input[i++] as number;
        if ((byte4 & 0xc0) !== 0x80) {
          i--;
          continue;
        }
        codepoint = ((byte1 & 0x07) << 18) | ((byte2 & 0x3f) << 12) | ((byte3 & 0x3f) << 6) | (byte4 & 0x3f);
        if (codepoint < 0x010000 || codepoint > 0x10ffff) {
          continue;
        }
        out.push(codepoint);
      }
      // Any other byte is skipped.
    }
  }

  /** Held bytes as the engine reads them: up to the first zero. */
  pending(): number[] {
    const bytes: number[] = [];
    for (const b of this.interim) {
      if (b === 0) break;
      bytes.push(b);
    }
    return bytes;
  }
}

export class GroundTracker {
  private _state: ParserState = ParserState.GROUND;
  /** Bytes of the sequence in progress, without in-place executed controls. */
  private _sequence: number[] = [];
  private readonly _decoder = new Utf8Decoder();
  private readonly _codepoints: number[] = [];

  get state(): ParserState {
    return this._state;
  }

  /** Bytes needed to put a fresh parser and decoder where this one stands. */
  carry(): Uint8Array {
    return Uint8Array.from([...this._sequence, ...this._decoder.pending()]);
  }

  get carryLength(): number {
    return this._sequence.length + this._decoder.pending().length;
  }

  get atGround(): boolean {
    return this._state === ParserState.GROUND && this._decoder.pending().length === 0;
  }

  /** Incomplete UTF-8 bytes, as the engine's decoder holds them. */
  get utf8Pending(): number[] {
    return this._decoder.pending();
  }

  /** Feeds one write, sliced exactly as InputHandler.parse slices it. */
  feed(bytes: Uint8Array): void {
    for (let i = 0; i < bytes.length; i += MAX_PARSEBUFFER_LENGTH) {
      this._codepoints.length = 0;
      this._decoder.decode(bytes.subarray(i, Math.min(i + MAX_PARSEBUFFER_LENGTH, bytes.length)), this._codepoints);
      for (const cp of this._codepoints) {
        this._codepoint(cp, cp < 0x80 ? [cp] : utf8(cp));
      }
    }
  }

  private _codepoint(cp: number, raw: number[]): void {
    const code = cp < NON_ASCII_PRINTABLE ? cp : NON_ASCII_PRINTABLE;
    const entry = TABLE[this._state * 256 + code] as number;
    const action = entry >> 4;
    let next = (entry & 0xf) as ParserState;
    // OSC and DCS ended by ESC continue straight into ESCAPE (EscapeSequenceParser.parse).
    if (cp === 0x1b && (action === Action.OSC_END || action === Action.DCS_UNHOOK)) {
      next = ParserState.ESCAPE;
    }
    const from = this._state;
    this._state = next;
    if (next === ParserState.GROUND) {
      this._sequence = [];
      return;
    }
    if (action === Action.EXECUTE && executesInPlace(from) && next === from) {
      return;
    }
    if (from === ParserState.GROUND || INTRODUCERS.has(cp)) {
      // ESC and the C1 introducers start a fresh sequence from any state.
      this._sequence = [];
    }
    for (const b of raw) {
      this._sequence.push(b);
    }
  }
}
