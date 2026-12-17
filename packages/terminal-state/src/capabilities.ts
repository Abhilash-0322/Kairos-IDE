// The declared capability set (M3 section 4; KAI-007 SC13; master plan D3).
// Each item has one tier. A guaranteed item maps to the tests that prove it;
// every other item maps to a test showing its stated behavior. Tiers move only
// by master plan amendment with the maintainer's approval.

export type Tier = "guaranteed" | "approximate" | "live-only" | "off" | "client-local";

export type Capability = {
  item: string;
  tier: Tier;
  how: string;
  /** Test titles (substrings) in conformance/test/terminal that prove the tier. */
  tests: string[];
  /** Name reported in SnapshotMeta.approximations when active, if any. */
  approximation?: string;
};

export const TERM = "xterm-256color";

export const DECLARED_CAPABILITIES: readonly Capability[] = [
  { item: "Characters, width, wrap flags", tier: "guaranteed", how: "Content serializer; wrapped first line restored by the adapter", tests: ["matches its pinned digests", "an unmutated restore matches", "name: \"one cell\""] },
  { item: "Colors: 16, 256, truecolor; SGR attributes", tier: "guaranteed", how: "Content serializer (extended port pending amendment A1)", tests: ["name: \"one attribute\"", "name: \"one colour\"", "name: \"one underline style\"", "the port matches upstream bytes"] },
  { item: "Normal and alternate buffers, active buffer", tier: "guaranteed", how: "Content serializer; alternate entered with ?1047h", tests: ["M3-C18 normal saved cursor under alt", "M3-C7 (alternate)"] },
  { item: "Cursor position, including pending wrap", tier: "guaranteed", how: "Adapter final CUP and reprint", tests: ["name: \"one cursor field\"", "M3-C21 pending wrap"] },
  { item: "Modes ?1, ?66, ?2004, 4, ?45, ?1004, ?7", tier: "guaranteed", how: "Adapter, from public modes", tests: ["name: \"one mode\"", "M3-C3 modes"] },
  { item: "Origin mode ?6", tier: "guaranteed", how: "Adapter, before the final CUP", tests: ["M3-C21 origin mode"] },
  { item: "Mouse tracking ?9, ?1000, ?1002, ?1003", tier: "guaranteed", how: "Adapter, from public modes", tests: ["M3-C6"] },
  { item: "Mouse encoding ?1006, ?1016", tier: "guaranteed", how: "Adapter (engine probe)", tests: ["M3-C6", "name: \"mouse encoding\""] },
  { item: "Scroll region DECSTBM, per buffer", tier: "guaranteed", how: "Adapter (engine probe)", tests: ["M3-C7", "name: \"scroll region\""] },
  { item: "Cursor visibility ?25", tier: "guaranteed", how: "Adapter (engine probe)", tests: ["M3-C18 ?25", "name: \"cursor visibility\""] },
  { item: "Synchronized output ?2026", tier: "guaranteed", how: "Adapter; snapshot waits for the block within waitMs", tests: ["M3-C17", "a snapshot waits for the block to end", "captures anyway and says sync_active"] },
  { item: "Saved cursor DECSC: position, pen, charset", tier: "guaranteed", how: "Adapter; both buffers", tests: ["M3-C18 DECSC", "name: \"saved cursor\""] },
  { item: "Charsets G0-G3 and active shift", tier: "guaranteed", how: "Adapter; a DECRC-only charset restored by a final DECRC", tests: ["M3-C18 charsets", "name: \"charset\""] },
  { item: "Cursor style DECSCUSR, blink ?12", tier: "guaranteed", how: "Adapter; ?12 only when the application set it", tests: ["M3-C18 DECSCUSR", "M3-C18 ?12", "name: \"cursor style\""] },
  { item: "Tab stops, per buffer", tier: "guaranteed", how: "Adapter (engine probe)", tests: ["M3-C18 tab stops", "name: \"tab stop\""] },
  { item: "Parser mid-sequence state", tier: "guaranteed", how: "Carried: GroundTracker bytes since ground, bug-compatible with the engine decoder", tests: ["M3-C5 carry"] },
  { item: "Preceding character (combining marks after a cut)", tier: "guaranteed", how: "Adapter ends the payload by reprinting the last printed cell", tests: ["join state (combining mark after cut)"] },
  { item: "App-set palette (OSC 4, 10, 11, 12 set forms)", tier: "approximate", how: "Client keeps its theme; queries answered from the session palette", tests: ["palette_set is flagged"], approximation: "palette_set" },
  { item: "DECSCA protected cells", tier: "approximate", how: "Selective erase may differ after restore", tests: ["DECSCA protection is not restored"] },
  { item: "REP (CSI b) whose preceding character fell before the cut", tier: "approximate", how: "Restored by the preceding-character reprint when the pen matches; otherwise flagged", tests: ["REP after a cut"], approximation: "preceding_character" },
  { item: "Scrollback beyond snapshot_max_bytes", tier: "approximate", how: "Oldest rows dropped by halving, count stated", tests: ["M3-C20"], approximation: "scrollback_dropped" },
  { item: "OSC 8 hyperlinks", tier: "live-only", how: "Link target lost; existing underlines survive", tests: ["hyperlink target is not restored"], approximation: "hyperlink_open" },
  { item: "Window and icon titles", tier: "live-only", how: "Not serialized", tests: ["titles are not restored"] },
  { item: "Inline images", tier: "off", how: "Ignored", tests: ["sixel-like DCS leaves no trace"] },
  { item: "OSC 52 clipboard", tier: "off", how: "Ignored", tests: ["OSC 52 has no effect"] },
  { item: "Selection, viewport scroll offset, bell", tier: "client-local", how: "Not terminal state", tests: [] },
];
