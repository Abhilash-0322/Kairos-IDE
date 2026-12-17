// Picks the desktop workbench or the mobile shell (renderer/mobile/). One web
// UI serves both: the Tauri 2 iOS and Android targets and the M12 phone PWA
// load this same renderer (master plan M13 "Post-MVP mobile", M12).
export type Layout = "desktop" | "mobile";

/** Narrow touch screens get the mobile shell; a mouse or a wide window keeps the desktop. */
export const MOBILE_QUERY = "(max-width: 760px) and (pointer: coarse)";

export function chooseLayout(win: { location?: { search: string }; matchMedia?: (query: string) => { matches: boolean } } | undefined = globalThis.window): Layout {
  if (win === undefined) return "desktop";
  // An explicit ?layout= wins, so a desktop developer can open the mobile shell.
  const forced = new URLSearchParams(win.location?.search ?? "").get("layout");
  if (forced === "mobile" || forced === "desktop") return forced;
  try {
    return win.matchMedia?.(MOBILE_QUERY).matches === true ? "mobile" : "desktop";
  } catch {
    return "desktop";
  }
}
