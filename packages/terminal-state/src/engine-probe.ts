// Every private read of xterm engine state lives in this file (M3 section 5.4).
// addon-serialize 0.14.0 omits the state read here, and the public API has no
// accessor for it. The reads work on both @xterm/headless and @xterm/xterm,
// because both bundles share the same core and keep private names unmangled at
// the pinned 6.0.0. selfTest() checks every read at process start, so an
// upstream rename fails closed with `probe_failed` instead of restoring wrong
// state.

/** Pen and saved-pen words, as the engine packs them (common/buffer/Constants.ts). */
export type AttrWords = {
  fg: number;
  /** bg with HAS_EXTENDED masked out; extended content is carried separately. */
  bg: number;
  underlineStyle: number;
  /** Underline colour word (mode bits plus RGB or index); -1 means "same as fg". */
  underlineColor: number;
};

export type BufferProbe = {
  x: number;
  y: number;
  ybase: number;
  scrollTop: number;
  scrollBottom: number;
  savedX: number;
  /** Absolute saved row (ybase + y at DECSC time). */
  savedY: number;
  savedAttr: { fg: number; bg: number };
  /** Designator of the saved charset ("B" for US ASCII). */
  savedCharset: string;
  /** Sorted tab stop columns below `cols`. */
  tabs: number[];
};

export type EngineState = {
  activeBuffer: "normal" | "alternate";
  normal: BufferProbe;
  alt: BufferProbe;
  mouseEncoding: "DEFAULT" | "SGR" | "SGR_PIXELS";
  mouseProtocol: string;
  cursorHidden: boolean;
  /** DECSCUSR state; undefined when the application never set it or reset it with 0. */
  cursorStyle: "block" | "underline" | "bar" | undefined;
  cursorStyleBlink: boolean | undefined;
  /** The terminal option ?12 writes. */
  cursorBlinkOption: boolean;
  /** G0-G3 designators. */
  charsets: [string, string, string, string];
  glevel: number;
  /** Designator of the charset in effect (may differ from G[glevel] after DECRC). */
  charset: string;
  pen: AttrWords;
  synchronizedOutput: boolean;
  originMode: boolean;
  wraparound: boolean;
  /** Parser's preceding-character join state; nonzero only right after a print. */
  joinState: number;
  /** An OSC 8 hyperlink is open in the pen; hyperlinks are live-only. */
  penLinked: boolean;
};

export type ParserProbe = { state: number; utf8Interim: number[] };

export class ProbeError extends Error {
  constructor(path: string) {
    super(`engine probe: ${path} is missing or has an unexpected type`);
    this.name = "ProbeError";
  }
}

const HAS_EXTENDED = 0x10000000;

/**
 * SGR 58 sets `_curAttrData.extended` without setting bg's HAS_EXTENDED bit,
 * which gates every extended read, so the pen's underline colour was invisible
 * to the probe and dropped from snapshots (KAI-007 finding F7). Present the
 * pen with the bit set so `attrWords` and `cellExtras` read it like a buffer
 * cell. Buffer cells always carry the bit when extended content exists.
 */
function penWithExtended(attr: unknown, path: string): unknown {
  const bg = num(attr, "bg", path);
  if (bg & HAS_EXTENDED) return attr;
  const extended = (attr as Obj)["extended"] as Obj | undefined;
  if (!extended) return attr;
  const hasContent = num(extended, "_ext", `${path}.extended`) !== 0 || num(extended, "_urlId", `${path}.extended`) !== 0;
  if (!hasContent) return attr;
  return new Proxy(attr as object, {
    get: (target, prop) => (prop === "bg" ? bg | HAS_EXTENDED : Reflect.get(target, prop)),
  });
}
const UNDERLINE = 0x10000000;

type Obj = Record<string, unknown>;

function field(obj: unknown, name: string, path: string): unknown {
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) {
    throw new ProbeError(path);
  }
  const value = (obj as Obj)[name];
  if (value === undefined) {
    throw new ProbeError(`${path}.${name}`);
  }
  return value;
}

function num(obj: unknown, name: string, path: string): number {
  const value = field(obj, name, path);
  if (typeof value !== "number") {
    throw new ProbeError(`${path}.${name}`);
  }
  return value;
}

function bool(obj: unknown, name: string, path: string): boolean {
  const value = field(obj, name, path);
  if (typeof value !== "boolean") {
    throw new ProbeError(`${path}.${name}`);
  }
  return value;
}

function core(term: unknown): Obj {
  return field(term, "_core", "terminal") as Obj;
}

// Charset objects are module constants, so identity differs between bundles.
// A content fingerprint maps any bundle's charset object to its designator.
const DESIGNATORS = ["0", "A", "B", "4", "C", "5", "R", "Q", "K", "Y", "E", "6", "Z", "H", "7", "="];
let fingerprints: Map<string, string> | null = null;

function fingerprint(charset: unknown): string {
  if (charset === undefined || charset === null) {
    return "";
  }
  const entries = Object.entries(charset as Record<string, string>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(entries);
}

/** Builds the fingerprint table from a scratch terminal of any xterm bundle. */
export function learnCharsets(makeScratch: () => unknown): void {
  if (fingerprints) {
    return;
  }
  const table = new Map<string, string>();
  for (const designator of DESIGNATORS) {
    const term = makeScratch();
    writeSyncForProbe(term, `\x1b(${designator}`);
    const charsets = field(field(core(term), "_charsetService", "core"), "_charsets", "core._charsetService") as unknown[];
    const key = fingerprint(charsets[0]);
    if (!table.has(key)) {
      table.set(key, designator);
    }
    disposeScratch(term);
  }
  if (!table.has("")) {
    table.set("", "B");
  }
  fingerprints = table;
}

function designatorOf(charset: unknown, path: string): string {
  if (!fingerprints) {
    throw new ProbeError(`${path} (charset table not learned)`);
  }
  const found = fingerprints.get(fingerprint(charset));
  if (found === undefined) {
    throw new ProbeError(`${path} (unknown charset)`);
  }
  return found;
}

/** Synchronous write used only by selfTest and charset learning, on scratch terminals. */
export function writeSyncForProbe(term: unknown, data: string): void {
  const writeSync = field(core(term), "writeSync", "core");
  if (typeof writeSync !== "function") {
    throw new ProbeError("core.writeSync");
  }
  (writeSync as (d: string) => void).call(core(term), data);
}

function disposeScratch(term: unknown): void {
  const dispose = (term as { dispose?: () => void }).dispose;
  if (typeof dispose === "function") {
    dispose.call(term);
  }
}

export function attrWords(attr: unknown, path: string): AttrWords {
  const fg = num(attr, "fg", path);
  const bgRaw = num(attr, "bg", path);
  let underlineStyle = 0;
  let underlineColor = -1;
  if (fg & UNDERLINE) {
    underlineStyle = 1;
    if (bgRaw & HAS_EXTENDED) {
      const extended = field(attr, "extended", path);
      underlineStyle = num(extended, "underlineStyle", `${path}.extended`);
      const urlId = (extended as Obj)["urlId"];
      if (typeof urlId === "number" && urlId !== 0) {
        // The getter reports DASHED for any hyperlink. Hyperlinks are live-only
        // (M3 section 4), so read the style the application actually set.
        underlineStyle = (num(extended, "_ext", `${path}.extended`) & 0x1c000000) >>> 26;
      }
    }
  }
  if (bgRaw & HAS_EXTENDED) {
    const extended = field(attr, "extended", path);
    const color = num(extended, "underlineColor", `${path}.extended`);
    const mode = color & 0x3000000;
    // Palette modes keep stale RGB bits after 58:2 then 58:5; xterm reads only
    // the low byte for them (AttributeData.getUnderlineColor), so normalize.
    underlineColor = color === -1 || mode === 0 ? -1 : mode === 0x3000000 ? color & 0x3ffffff : mode | (color & 0xff);
  }
  return { fg: fg >>> 0, bg: (bgRaw & ~HAS_EXTENDED) >>> 0, underlineStyle, underlineColor };
}

function probeBuffer(buffer: unknown, cols: number, path: string): BufferProbe {
  const tabsObj = field(buffer, "tabs", path) as Record<string, boolean | undefined>;
  const tabs: number[] = [];
  for (const [key, on] of Object.entries(tabsObj)) {
    const column = Number(key);
    if (on && column < cols) {
      tabs.push(column);
    }
  }
  tabs.sort((a, b) => a - b);
  const saved = field(buffer, "savedCurAttrData", path);
  return {
    x: num(buffer, "x", path),
    y: num(buffer, "y", path),
    ybase: num(buffer, "ybase", path),
    scrollTop: num(buffer, "scrollTop", path),
    scrollBottom: num(buffer, "scrollBottom", path),
    savedX: num(buffer, "savedX", path),
    savedY: num(buffer, "savedY", path),
    // DECSC saves only the fg and bg words, so extended attributes are not part of it.
    savedAttr: { fg: num(saved, "fg", `${path}.savedCurAttrData`) >>> 0, bg: (num(saved, "bg", `${path}.savedCurAttrData`) & ~HAS_EXTENDED) >>> 0 },
    savedCharset: designatorOf((buffer as Obj)["savedCharset"], `${path}.savedCharset`),
    tabs,
  };
}

/** Reads every piece of state addon-serialize omits. Throws ProbeError on drift. */
export function readEngineState(term: unknown): EngineState {
  const c = core(term);
  const buffers = field(c, "buffers", "core");
  const normal = field(buffers, "normal", "core.buffers");
  const alt = field(buffers, "alt", "core.buffers");
  const active = field(buffers, "active", "core.buffers");
  const cols = num(term, "cols", "terminal");
  const mouse = field(c, "coreMouseService", "core");
  const coreService = field(c, "coreService", "core");
  const modes = field(coreService, "decPrivateModes", "core.coreService") as Obj;
  const charsetService = field(c, "_charsetService", "core");
  const inputHandler = field(c, "_inputHandler", "core");
  const options = field(c, "optionsService", "core");
  const rawOptions = field(options, "rawOptions", "core.optionsService");
  const charsets = field(charsetService, "_charsets", "core._charsetService") as unknown[];
  const encoding = field(mouse, "activeEncoding", "core.coreMouseService");
  if (encoding !== "DEFAULT" && encoding !== "SGR" && encoding !== "SGR_PIXELS") {
    throw new ProbeError(`core.coreMouseService.activeEncoding (${String(encoding)})`);
  }
  const style = modes["cursorStyle"];
  if (style !== undefined && style !== "block" && style !== "underline" && style !== "bar") {
    throw new ProbeError("core.coreService.decPrivateModes.cursorStyle");
  }
  const styleBlink = modes["cursorBlink"];
  if (styleBlink !== undefined && typeof styleBlink !== "boolean") {
    throw new ProbeError("core.coreService.decPrivateModes.cursorBlink");
  }
  return {
    activeBuffer: active === alt ? "alternate" : "normal",
    normal: probeBuffer(normal, cols, "core.buffers.normal"),
    alt: probeBuffer(alt, cols, "core.buffers.alt"),
    mouseEncoding: encoding,
    mouseProtocol: String(field(mouse, "activeProtocol", "core.coreMouseService")),
    cursorHidden: bool(coreService, "isCursorHidden", "core.coreService"),
    cursorStyle: style,
    cursorStyleBlink: styleBlink,
    cursorBlinkOption: bool(rawOptions, "cursorBlink", "core.optionsService.rawOptions"),
    charsets: [0, 1, 2, 3].map((g) => designatorOf(charsets[g], `core._charsetService._charsets[${g}]`)) as [string, string, string, string],
    glevel: num(charsetService, "glevel", "core._charsetService"),
    charset: designatorOf((charsetService as Obj)["charset"], "core._charsetService.charset"),
    pen: attrWords(penWithExtended(field(inputHandler, "_curAttrData", "core._inputHandler"), "core._inputHandler._curAttrData"), "core._inputHandler._curAttrData"),
    synchronizedOutput: bool(modes, "synchronizedOutput", "core.coreService.decPrivateModes"),
    originMode: bool(modes, "origin", "core.coreService.decPrivateModes"),
    wraparound: bool(modes, "wraparound", "core.coreService.decPrivateModes"),
    joinState: num(field(inputHandler, "_parser", "core._inputHandler"), "precedingJoinState", "core._inputHandler._parser"),
    penLinked: cellExtras(penWithExtended(field(inputHandler, "_curAttrData", "core._inputHandler"), "core._inputHandler._curAttrData")).urlId !== 0,
  };
}

/** The live pen object, for the content serializer's final SGR. */
export function penObject(term: unknown): unknown {
  return penWithExtended(field(field(core(term), "_inputHandler", "core"), "_curAttrData", "core._inputHandler"), "core._inputHandler._curAttrData");
}

/** Test-only: the engine's own parser position, compared against GroundTracker (M3 section 5.2). */
export function readParserState(term: unknown): ParserProbe {
  const inputHandler = field(core(term), "_inputHandler", "core");
  const parser = field(inputHandler, "_parser", "core._inputHandler");
  const decoder = field(inputHandler, "_utf8Decoder", "core._inputHandler");
  const interim = field(decoder, "interim", "core._inputHandler._utf8Decoder") as Uint8Array;
  const bytes: number[] = [];
  for (const byte of interim) {
    if (byte === 0) {
      break;
    }
    bytes.push(byte);
  }
  return { state: num(parser, "currentState", "core._inputHandler._parser"), utf8Interim: bytes };
}

/** Extended cell attributes (underline style and colour) for a public buffer cell object. */
export function cellExtras(cell: unknown): { underlineStyle: number; underlineColor: number; urlId: number } {
  const words = attrWords(cell, "cell");
  const bg = num(cell, "bg", "cell");
  let urlId = 0;
  if (bg & HAS_EXTENDED) {
    const value = (field(cell, "extended", "cell") as Obj)["urlId"];
    urlId = typeof value === "number" ? value : 0;
  }
  return { underlineStyle: words.underlineStyle, underlineColor: words.underlineColor, urlId };
}
