// Writes the synthetic corpus fixtures. Each one is small, deterministic, and
// exists to catch a named failure (KAI-007 "What a good implementation looks
// like"). Chunk boundaries come from a seeded generator, so fragmentation
// lands inside sequences and multibyte characters.
//
// Usage: node conformance/terminal/tools/generate-synthetic.mjs
// Then:  node conformance/terminal/tools/pin-corpus.mjs
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CORPUS_DIR, fixtureText, storedEvents } from "../corpus.mjs";

const encoder = new TextEncoder();

function rng(seed) {
  let s = seed >>> 0;
  return (n) => {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    return (s >>> 8) % n;
  };
}

/** Splits text into output events of 1..maxChunk bytes, ignoring character boundaries. */
function fragment(text, seed, maxChunk) {
  const bytes = encoder.encode(text);
  const next = rng(seed);
  const events = [];
  let t = 0;
  for (let at = 0; at < bytes.length; ) {
    const size = 1 + next(maxChunk);
    events.push({ kind: "output", t, bytes: bytes.subarray(at, Math.min(at + size, bytes.length)) });
    at += size;
    t += 1 + next(3);
  }
  return events;
}

/** Builds events from parts: strings are output (fragmented), arrays are resizes. */
function script(parts, seed, maxChunk) {
  const events = [];
  let t = 0;
  parts.forEach((part, i) => {
    if (Array.isArray(part)) {
      events.push({ kind: "resize", t, cols: part[0], rows: part[1] });
      return;
    }
    for (const e of fragment(part, seed + i * 7919, maxChunk)) {
      events.push({ ...e, t: t + e.t });
    }
    t = (events.at(-1)?.t ?? t) + 5;
  });
  return events;
}

const lorem = (n, seed) => {
  const words = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu"];
  const next = rng(seed);
  return Array.from({ length: n }, () => words[next(words.length)]).join(" ");
};

const FIXTURES = [
  {
    name: "fragmented-sequences",
    purpose: "CSI, OSC, DCS, SOS/PM/APC, C1, and UTF-8 split at random byte offsets; C0 controls inside CSI; CAN and SUB aborts; ESC-terminated strings.",
    catches: ["stray glyphs from a mid-sequence cut", "carry replays an executed C0 control", "lost OSC/DCS terminator state"],
    covers: ["fragmented-csi", "fragmented-osc", "fragmented-dcs"],
    cols: 80,
    rows: 24,
    events: script(
      [
        "\x1b[1;31mred bold\x1b[0m \x1b[38;5;208morange\x1b[39m \x1b[48;2;10;20;30mtruecolor bg\x1b[0m\r\n",
        "\x1b]0;window title here\x07\x1b]2;another title\x1b\\title set\r\n",
        "\x1b]8;id=x;https://example.invalid/path\x1b\\hyperlink text\x1b]8;;\x1b\\ after\r\n",
        "\x1bPq#0;2;0;0;0#1;2;100;100;0~~~~\x1b\\sixel-like dcs ignored\r\n",
        "\x1bX sos string \x1b\\\x1b^ pm string \x1b\\\x1b_ apc string \x1b\\strings done\r\n",
        "csi with c0 inside: \x1b[1\n;4mstyled?\x1b[0m\r\n",
        "csi aborted by can: \x1b[31\x18not red\r\n",
        "csi aborted by sub: \x1b[32\x1anot green\r\n",
        "esc interrupts csi: \x1b[33\x1b[34mblue\x1b[0m\r\n",
        "osc ended by can: \x1b]0;abc\x18visible\r\n",
        "c1 csi via utf8: \u009b1mC1 bold\u009b0m plain\r\n",
        "c1 osc via utf8: \u009d0;c1 title\u009c after c1 osc\r\n",
        "utf8: café naïve über € ☃ 😀 end\r\n",
        "private: \x1b[?25l\x1b[?25h\x1b[?1h\x1b[?1l\x1b=\x1b>\r\n",
        "params: \x1b[38:2::10:20:30mcolon truecolor\x1b[0m \x1b[4:3mcurly\x1b[4:0m\r\n",
        "\x1b[5;10H\x1b[2Kmoved and erased\x1b[10;1H",
      ],
      101,
      5,
    ),
  },
  {
    name: "utf8-wide-combining",
    purpose: "Wide CJK and emoji, combining marks, wide characters at the right edge and in pending wrap, with cuts inside multibyte sequences.",
    catches: ["split UTF-8 decoded as replacement glyphs", "wide-char wrap misplaced after restore", "combining mark lost"],
    covers: ["wide-chars"],
    cols: 20,
    rows: 8,
    events: script(
      [
        "中文字符测试中文字符测试\r\n",
        "é ä ñ combining\r\n",
        "😀👍🎉 emoji 👨‍👩‍👧\r\n",
        "123456789012345678中文 wraps\r\n",
        "1234567890123456789中 edge\r\n",
        "\x1b[8;19H中",
      ],
      202,
      3,
    ),
  },
  {
    name: "resize-reflow",
    purpose: "Long wrapped lines with scrollback, then narrower, wider, shorter, and taller resizes mid-stream, including inside the alternate screen.",
    catches: ["reflow differs between model and restored client", "resize resets margins", "snapshot dimensions disagree with stream position"],
    covers: ["resize-reflow"],
    cols: 40,
    rows: 10,
    events: script(
      [
        `${lorem(60, 1)}\r\n${lorem(40, 2)}\r\n`,
        "\x1b[2;8r\x1b[5;5Hregion",
        [30, 10],
        `\r\n${lorem(30, 3)}\r\n`,
        [55, 12],
        `${lorem(25, 4)}`,
        [55, 6],
        "\x1b[?1049h\x1b[Halt screen text\r\nsecond",
        [70, 15],
        "\x1b[3;3Hafter resize in alt",
        "\x1b[?1049l",
        [44, 9],
        `\r\n${lorem(20, 5)}`,
      ],
      303,
      24,
    ),
  },
  {
    name: "device-queries",
    purpose: "DA1, DA2, DSR, CPR, DECXCPR, DECRQM, DECRQSS, XTWINOPS 18, and OSC 4/10/11/12 queries interleaved with output and split across chunks.",
    catches: ["client answers a query", "replay produces replies", "model answers twice"],
    covers: ["queries"],
    cols: 80,
    rows: 24,
    events: script(
      [
        "before queries\r\n",
        "\x1b[c",
        "\x1b[>c",
        "\x1b[5n\x1b[6n",
        "\x1b[3;7H\x1b[?6n",
        "\x1b[?2004$p\x1b[4$p",
        "\x1bP$qm\x1b\\\x1bP$qr\x1b\\",
        "\x1b[18t",
        "\x1b]10;?\x1b\\\x1b]11;?\x07\x1b]12;?\x1b\\\x1b]4;1;?;200;?\x1b\\",
        "\x1b]11;rgb:1010/2020/3030\x1b\\\x1b]11;?\x1b\\",
        "\r\nafter queries",
      ],
      404,
      4,
    ),
  },
  {
    name: "mouse-encodings",
    purpose: "Mouse tracking with SGR encoding 1006 and pixel encoding 1016, toggled; the serializer omits both.",
    catches: ["mode 1006 lost on restore (MP gate)", "mouse protocol restored without encoding"],
    covers: ["mouse"],
    cols: 80,
    rows: 24,
    events: script(
      ["\x1b[?1000h\x1b[?1006hclick here\r\n", "\x1b[?1003h\x1b[?1016hany-event pixels\r\n", "\x1b[?1016l\x1b[?1002h\x1b[?1006hdrag sgr\r\n"],
      505,
      6,
    ),
  },
  {
    name: "scroll-regions",
    purpose: "DECSTBM regions in both buffers with scrolling, IND, RI, origin mode, and margins active at many cuts.",
    catches: ["scroll region lost on restore", "DECSTBM homes the cursor after the final CUP", "origin-relative cursor wrong"],
    covers: ["scroll-region"],
    cols: 40,
    rows: 12,
    events: script(
      [
        "header line\r\n\x1b[3;10r\x1b[10;1H",
        Array.from({ length: 15 }, (_, i) => `scrolling line ${i}\n\r`).join(""),
        "\x1b[3;1H\x1bMreverse indexed\x1bD\x1bD",
        "\x1b[?6h\x1b[2;2Horigin relative\x1b[?6l",
        "\x1b[?1049h\x1b[5;8r\x1b[8;1H",
        Array.from({ length: 6 }, (_, i) => `alt scroll ${i}\n\r`).join(""),
        "\x1b[?1049l\x1b[12;1Hback to normal",
      ],
      606,
      9,
    ),
  },
  {
    name: "synchronized-output",
    purpose: "Mode 2026 blocks around full redraws, including one still open at the end of the stream and one in the alternate screen.",
    catches: ["torn frame presented as final", "mode 2026 lost on restore (serializer skips it)"],
    covers: ["sync-output"],
    cols: 50,
    rows: 10,
    events: script(
      [
        "\x1b[?2026h\x1b[H\x1b[2Jframe one\r\nline two\x1b[?2026l",
        "\x1b[?2026h\x1b[H\x1b[2Jframe two\r\npartial",
        " rest of frame two\x1b[?2026l",
        "\x1b[?1049h\x1b[?2026h\x1b[Halt frame\x1b[?2026l",
        "\x1b[?2026h\x1b[Hunfinished alt frame",
      ],
      707,
      7,
    ),
  },
  {
    name: "tracked-state",
    purpose: "Saved cursor with pen and charset, G0-G3 designations with SO, SI, LS2, LS3, DECSCUSR, ?12, ?25, tab stops, insert mode, DECSTR, and RIS.",
    catches: ["saved cursor lost", "charset state lost", "cursor style lost", "tab stops reset", "soft reset not reflected"],
    covers: ["tracked-state"],
    cols: 60,
    rows: 12,
    events: script(
      [
        "\x1b[4;10H\x1b[1;35m\x1b(0\x1b7\x1b[0m\x1b(Bmoved away\r\n",
        "\x1b)0\x1b*A\x1b+0\x0elqqk\x0f \x1bn#\x1bo q\x0f plain\r\n",
        "\x1b[4 q\x1b[?12h\x1b[?25l\r\n",
        "\x1b[3g\x1b[5G\x1bH\x1b[13G\x1bH\x1b[40G\x1bH\r\ttab\ttab\ttab\r\n",
        "\x1b[4hinserted\x1b[1Gxx\x1b[4l\r\n",
        "\x1b8restored here\r\n",
        "\x1b[!pafter soft reset\r\n",
        "\x1b[6 q\x1b[?25l\x1b[2;3H\x1b[33m\x1b7\x1b[0m\x1b[10;1H",
        "\x1bcafter full reset\r\n\x1b[2 q\x1b)0\x0eqqq\x1b[5;20H",
      ],
      808,
      6,
    ),
  },
  {
    name: "alt-screen-variants",
    purpose: "Alternate screen entered and left through 47, 1047, and 1049, with saved cursors in both buffers and content behind them.",
    catches: ["normal saved cursor wrong after ?1049l", "alternate screen background fill differs", "cut at alt-screen entry or exit"],
    covers: ["alt-screen"],
    cols: 40,
    rows: 10,
    events: script(
      [
        "normal content line 1\r\nnormal line 2\x1b[2;5H\x1b[32m",
        "\x1b[?1049h\x1b[44mblue alt\x1b[5;5H\x1b7\x1b[0m",
        "\x1b[?1049l after 1049 exit",
        "\x1b[?1047hsecond alt\x1b[?1047l after 1047",
        "\x1b[?47hthird alt\x1b[3;3H\x1b[?47l after 47",
        "\x1b[6;1H\x1b7\x1b[?1049h\x1b[Hstill in alt at end\x1b[4;4H",
      ],
      909,
      5,
    ),
  },
  {
    name: "sgr-extended",
    purpose: "Underline styles 4:1 to 4:5, underline colour 58 in palette and RGB forms, and every SGR flag, in scrollback and viewport.",
    catches: ["underline style or colour lost (finding F1)", "flag combinations mis-diffed", "default underline colour emitted as SGR 59, restoring as white (finding F6)"],
    covers: ["sgr"],
    cols: 50,
    rows: 6,
    events: script(
      [
        "\x1b[4:1msingle\x1b[4:2mdouble\x1b[4:3mcurly\x1b[4:4mdotted\x1b[4:5mdashed\x1b[0m\r\n",
        "\x1b[4;58:5:196mred underline\x1b[58:2::0:200:0mgreen rgb\x1b[59mfg colour\x1b[0m\r\n",
        // F6: default underline colour reached through SGR 0 (raw 0), not 59.
        "\x1b[58:5:196m\x1b[4:3mcoloured\x1b[0m\x1b[4mreset-default\x1b[0m \x1b[4:2;58:2::10:200:30mrgb\x1b[0m\x1b[4mplain\x1b[0m\r\n",
        "\x1b[1mb\x1b[2md\x1b[3mi\x1b[5mk\x1b[7mr\x1b[8mh\x1b[9ms\x1b[53mo\x1b[22;23;25;27;28;29;55mplain\x1b[0m\r\n",
        "\x1b[1;2mbold dim\x1b[22;1mbold only\x1b[0m\r\n",
        Array.from({ length: 8 }, (_, i) => `\x1b[4:${(i % 5) + 1};58:5:${i}mscroll ${i}\x1b[0m\r\n`).join(""),
        "\x1b[4:3;58:2::255:0:0mpen left curly",
      ],
      1010,
      8,
    ),
  },
  {
    name: "erase-and-edit",
    purpose: "Background-colour erase through ED, EL, ECH, ICH, DCH, IL, DL, SU, SD, plus REP after a cut (approximate by name).",
    catches: ["BCE background lost on blank cells", "edit operations misplace cells after restore"],
    covers: ["bce", "edit"],
    cols: 40,
    rows: 10,
    events: script(
      [
        `${lorem(30, 6)}\r\n${lorem(20, 7)}`,
        "\x1b[44m\x1b[3;1H\x1b[K\x1b[5;5H\x1b[1J\x1b[0m",
        "\x1b[7;3H\x1b[42m\x1b[5X\x1b[0m\x1b[7;1H\x1b[3@ins\x1b[2P",
        "\x1b[2;1H\x1b[45m\x1b[2L\x1b[0m\x1b[1M\x1b[46m\x1b[2S\x1b[1T\x1b[0m",
        "\x1b[9;1HR\x1b[5b repeated",
      ],
      1111,
      6,
    ),
  },
];

for (const f of FIXTURES) {
  const fixture = {
    format: 1,
    name: f.name,
    kind: "synthetic",
    purpose: f.purpose,
    catches: f.catches,
    covers: f.covers,
    program: { name: "synthetic", version: "generate-synthetic@1" },
    platform: "any",
    recorded_at: "2026-11-10",
    term: "xterm-256color",
    cols: f.cols,
    rows: f.rows,
    events: storedEvents(f.events),
  };
  writeFileSync(join(CORPUS_DIR, `${f.name}.json`), fixtureText(fixture));
  console.log(`wrote ${f.name}.json: ${f.events.length} events`);
}

const generated = {
  format: 1,
  name: "truecolor-grid-200x2000",
  kind: "generated",
  purpose: "A unique truecolour fg and bg per cell over 200 columns and 2,050 lines: the snapshot-size worst case (M3-C20).",
  catches: ["snapshot exceeds snapshot_max_bytes", "scrollback halving drops the viewport"],
  covers: ["size-cap"],
  program: { name: "synthetic", version: "generators.mjs truecolor-grid@1" },
  platform: "any",
  recorded_at: "2026-11-10",
  term: "xterm-256color",
  cols: 200,
  rows: 50,
  generator: "truecolor-grid",
  params: { cols: 200, lines: 2050 },
};
writeFileSync(join(CORPUS_DIR, `${generated.name}.json`), fixtureText(generated));
console.log(`wrote ${generated.name}.json (generated)`);
