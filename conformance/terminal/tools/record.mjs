// Records a live program into a corpus fixture (KAI-007 SC1, R2).
//
// The program runs in a PTY at a fixed size with TERM=xterm-256color and a
// minimal environment. Its output feeds a TerminalStateAdapter model, which
// answers device queries exactly as Kairos will (the model is the sole source
// of replies, M3 section 8), and those replies go back to the PTY. Each PTY
// read becomes one event with its timing, so chunk boundaries are real.
//
// Scrubbing: home, scratch, user, and host names, account identifiers read at
// record time from local CLI config (never committed), e-mail addresses, and
// token-shaped strings are replaced in place with same-length filler, so chunk
// boundaries and screen layout stay intact. A post-scan refuses to write the
// fixture if any scrub term survives.
//
// Usage: node conformance/terminal/tools/record.mjs <scenario> [--dry-run]
// Extra private scrub terms: KAI007_SCRUB_TERMS="term1\nterm2" (not stored).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { CORPUS_DIR, fixtureText, storedEvents } from "../corpus.mjs";
import { createHeadlessAdapter, openModel } from "../harness.mjs";
import { SCENARIOS } from "./scenarios.mjs";

const ptyRequire = createRequire(new URL("../../../services/kairos-pty/package.json", import.meta.url));
const pty = ptyRequire("node-pty");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function accountTerms() {
  const terms = [];
  const tryJson = (path) => {
    try {
      return JSON.parse(readFileSync(path, "utf8"));
    } catch {
      return null;
    }
  };
  const claude = tryJson(join(homedir(), ".claude.json"));
  const account = claude?.oauthAccount ?? {};
  for (const key of ["emailAddress", "displayName", "organizationName", "accountUuid", "organizationUuid"]) {
    if (typeof account[key] === "string" && account[key].length >= 3) terms.push(account[key]);
  }
  const codex = tryJson(join(homedir(), ".codex", "auth.json"));
  const walk = (value) => {
    if (typeof value === "string" && value.length >= 8) terms.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(codex);
  for (const term of (process.env.KAI007_SCRUB_TERMS ?? "").split(/[\n,]/)) {
    if (term.trim().length >= 3) terms.push(term.trim());
  }
  return terms;
}

function baseTerms() {
  return [homedir(), userInfo().username, hostname(), hostname().split(".")[0], ...accountTerms()];
}

/** Re-applies scrubbing to a committed fixture in place (same-length, boundaries kept). */
async function rescrub(name) {
  const scenario = SCENARIOS[name];
  const path = join(CORPUS_DIR, `${scenario.name}.json`);
  const { loadFixture } = await import("../corpus.mjs");
  const { fixture, events } = loadFixture({ file: `${scenario.name}.json` });
  const { events: clean, replaced, leftovers } = scrub(events, [...baseTerms(), ...(scenario.scrub ?? [])]);
  if (leftovers.length > 0) throw new Error("scrub left terms in the stream");
  fixture.scrubbed_spans = (fixture.scrubbed_spans ?? 0) + replaced;
  fixture.events = storedEvents(clean);
  writeFileSync(path, fixtureText(fixture));
  console.log(`${scenario.name}: rescrubbed ${replaced} more spans`);
}

const TOKEN_PATTERNS = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
];

// Captures cursor moves so a split keeps them; built from a string to avoid a control-character literal.
const CURSOR_MOVE = new RegExp(`(${String.fromCharCode(0x1b)}\\[[0-9;]*[GC])`);

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Same-length replacement over the whole stream; chunk boundaries do not move. */
export function scrub(events, terms) {
  const outputs = events.filter((e) => e.kind === "output");
  let text = Buffer.concat(outputs.map((e) => Buffer.from(e.bytes))).toString("latin1");
  const literal = [...new Set(terms)].filter(Boolean).sort((a, b) => b.length - a.length);
  // Words of a multi-word term may be separated by cursor moves (CHA, CUF)
  // instead of spaces, so the separator matches either; only word bytes change.
  const SEP = "(?: |\\x1b\\[[0-9;]*[GC])+";
  const termPattern = (t) =>
    new RegExp(
      Buffer.from(t, "utf8")
        .toString("latin1")
        .split(" ")
        .map(escapeRegex)
        .join(SEP),
      "g",
    );
  const patterns = [...literal.map(termPattern), ...TOKEN_PATTERNS];
  let replaced = 0;
  for (const pattern of patterns) {
    text = text.replace(pattern, (match) => {
      replaced += 1;
      return match.split(CURSOR_MOVE).map((part, i) => (i % 2 === 1 ? part : part.replace(/[^ ]/g, "x"))).join("");
    });
  }
  const bytes = Buffer.from(text, "latin1");
  let at = 0;
  const scrubbed = events.map((e) => {
    if (e.kind !== "output") return e;
    const slice = new Uint8Array(bytes.subarray(at, at + e.bytes.length));
    at += e.bytes.length;
    return { ...e, bytes: slice };
  });
  const leftovers = literal.filter((t) => termPattern(t).test(text));
  return { events: scrubbed, replaced, leftovers };
}

function screenText(model) {
  const buffer = model.engineTerminal.buffer.active;
  const lines = [];
  for (let y = buffer.baseY; y < buffer.length; y++) lines.push(buffer.getLine(y)?.translateToString(true) ?? "");
  return lines.join("\n");
}

let scratchBase = "";

async function record(name, dryRun) {
  const scenario = SCENARIOS[name];
  if (!scenario) throw new Error(`unknown scenario ${name}; have ${Object.keys(SCENARIOS).join(", ")}`);
  // A fixed, generic directory: TUIs that draw cell diffs (ratatui) split a
  // displayed path into fragments no scrub pattern can match, so the path
  // itself must identify nothing. os.tmpdir() is per user on macOS.
  scratchBase = `/tmp/kai007-rec-${name}`;
  rmSync(scratchBase, { recursive: true, force: true });
  mkdirSync(scratchBase);
  const scratch = realpathSync(scratchBase);
  let ctx = {};
  try {
    ctx = scenario.setup?.(scratch) ?? {};
    const env = {
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: homedir(),
      USER: userInfo().username,
      LOGNAME: userInfo().username,
      SHELL: "/bin/zsh",
      TMPDIR: tmpdir(),
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      ...(scenario.env ?? {}),
    };
    const command = scenario.command(scratch, ctx);
    const version = execFileSync(command.file, scenario.versionArgs, { encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] })
      .split("\n")[0]
      .trim();
    const adapter = createHeadlessAdapter();
    const model = openModel(adapter, scenario.cols, scenario.rows);
    const events = [];
    const started = performance.now();
    let seq = 0;
    let modelChain = Promise.resolve();
    let exited = false;
    let rawSinceStep = "";
    const term = pty.spawn(command.file, command.args, { name: "xterm-256color", cols: scenario.cols, rows: scenario.rows, cwd: scratch, env, encoding: null });
    model.onReply((bytes) => {
      if (!exited) term.write(Buffer.from(bytes));
    });
    const push = (event) => {
      seq += 1;
      const withSeq = { ...event, seq };
      events.push(withSeq);
      modelChain = modelChain.then(() => model.apply(withSeq));
    };
    term.onData((data) => {
      const bytes = new Uint8Array(Buffer.from(data));
      rawSinceStep += Buffer.from(bytes).toString("latin1");
      push({ kind: "output", t: Math.round(performance.now() - started), bytes, replay: false });
    });
    term.onExit(() => {
      exited = true;
    });

    for (const step of scenario.steps) {
      if (step.wait) await sleep(step.wait);
      if (step.until) {
        const pattern = new RegExp(step.until, "i");
        const deadline = performance.now() + (step.timeout ?? 15000);
        let found = false;
        while (performance.now() < deadline && !exited) {
          await modelChain;
          if (pattern.test(screenText(model)) || pattern.test(rawSinceStep)) {
            found = true;
            break;
          }
          await sleep(50);
        }
        if (!found && !step.optional) {
          throw new Error(`step until /${step.until}/ timed out; screen:\n${screenText(model)}`);
        }
        if (!found) continue;
      }
      if (step.send !== undefined && !exited) {
        rawSinceStep = "";
        term.write(step.send);
      }
      if (step.resize && !exited) {
        await modelChain;
        term.resize(step.resize[0], step.resize[1]);
        push({ kind: "resize", t: Math.round(performance.now() - started), cols: step.resize[0], rows: step.resize[1] });
      }
      if (step.exit) {
        const deadline = performance.now() + step.exit;
        while (!exited && performance.now() < deadline) await sleep(50);
        if (!exited) {
          term.kill();
          await sleep(300);
        }
      }
    }
    if (!exited) {
      term.kill();
      await sleep(300);
    }
    await modelChain;
    const finalScreen = screenText(model);
    model.close();

    // The scratch path is generic by construction, so it is not scrubbed;
    // scrubbing a diff-drawn path only leaves partial fragments.
    const terms = [...baseTerms(), ...(scenario.scrub ?? [])];
    const { events: clean, replaced, leftovers } = scrub(events, terms);
    if (leftovers.length > 0) throw new Error(`scrub left ${leftovers.length} terms in the stream; fixture not written`);
    const fixture = {
      format: 1,
      name: scenario.name,
      kind: "recorded",
      purpose: scenario.purpose,
      catches: scenario.catches,
      covers: scenario.covers,
      program: { name: scenario.program, version },
      platform: `${process.platform}-${process.arch}`,
      recorded_at: new Date().toISOString().slice(0, 10),
      term: "xterm-256color",
      cols: scenario.cols,
      rows: scenario.rows,
      scrubbed_spans: replaced,
      steps: scenario.steps.map((s) => ({ ...s, send: s.send === undefined ? undefined : s.redact ? "<redacted>" : s.send })),
      events: storedEvents(clean),
    };
    const out = join(CORPUS_DIR, `${scenario.name}.json`);
    const bytes = clean.filter((e) => e.kind === "output").reduce((n, e) => n + e.bytes.length, 0);
    console.log(`${scenario.name}: ${version}; ${clean.length} events, ${bytes} bytes, ${replaced} scrubbed spans`);
    if (dryRun) {
      console.log(finalScreen);
    } else {
      writeFileSync(out, fixtureText(fixture));
      console.log(`wrote ${out}`);
    }
  } finally {
    ctx?.cleanup?.();
    if (existsSync(scratchBase)) rmSync(scratchBase, { recursive: true, force: true });
  }
}

const [name, flag] = process.argv.slice(2);
if (flag === "--rescrub") await rescrub(name);
else await record(name, flag === "--dry-run");
