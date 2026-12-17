// Shared TAP parsing for the test runners and ci:local's result labels.
// KAI-031: a skipped test used to surface only as a count ("83/84"), so a
// silently skipped host test looked like a pass.

/** Reads one `# <label> <n>` summary line from TAP output. */
export function tapCount(output, label) {
  const match = new RegExp(`^# ${label} (\\d+)$`, "m").exec(output);
  return match ? Number(match[1]) : 0;
}

/** Returns every skipped test as { test, reason } from TAP output. */
export function parseSkips(tap) {
  const skips = [];
  for (const line of tap.split("\n")) {
    const match = /^ok \d+ - (.+?) # SKIP ?(.*)$/.exec(line);
    if (match) {
      skips.push({ test: match[1], reason: match[2] || "no reason given" });
    }
  }
  return skips;
}

/** One printable line per skip, so the ci:local log names them all. */
export function skipLines(scope, tap) {
  return parseSkips(tap).map(({ test, reason }) => `skip ${scope}: ${test} — ${reason}`);
}

const unescapeXml = (text) =>
  text.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");

function attribute(attrs, name) {
  return unescapeXml(new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1] ?? "");
}

/**
 * Reads skipped tests from the junit side-channel with the file each came from;
 * TAP carries no file attribution. Node's junit output names no line for skips.
 */
export function parseJunitSkips(xml) {
  const skips = [];
  for (const match of xml.matchAll(/<testcase ([^>]*)>\s*<skipped[^>]*?\/>(\s*<\/testcase>)?/g)) {
    skips.push({ test: attribute(match[1], "name"), file: attribute(match[1], "file"), reason: attribute(match[0], "message") || "no reason given" });
  }
  return skips;
}

/** Printable skip lines with file attribution: skip <scope>: <test> — <reason> (<file>). */
export function junitSkipLines(scope, xml, stripPrefix = "") {
  return parseJunitSkips(xml).map(({ test, file, reason }) => `skip ${scope}: ${test} — ${reason} (${file.startsWith(stripPrefix) ? file.slice(stripPrefix.length) : file})`);
}
