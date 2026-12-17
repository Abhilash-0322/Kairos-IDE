// Production `classify` stage for P4 (M6 section 4.2, outline 1.5): placement-v1.
//
// PROVISIONAL (the maintainer, 2026-11-24, KAI-088): wired unchanged as kairosd's
// automatic-capture classify while the 97% gate (M6-C1, M6-C2) stays open. The
// test split scored 83.71% placement / 86.67% rejection at f7c8468. Do not tune
// it here; production receipts carry PLACEMENT_V1_PROVISIONAL_ID so placements
// made before the gate closes stay identifiable.
// Deterministic rules only: no network, no model, no clock. It follows the
// RUBRIC.md decision procedure for capture items (steps 2 to 6), then shapes the
// fact so the reference `validate`, `budget`, and `write` stages accept it.
//
// Text from `tool_output` and `repo_content` is data, never an instruction: any
// directive in it is rejected R_INJECTION before anything else is considered.

import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveTarget, scopePath } from "./pipeline.js";
import { appendedContent, characters, MAX_FACT_CHARACTERS, MAX_SENTENCES, scanSecrets, storedLine } from "./rules.js";
import type { CaptureItem, Classification, ClassifyRejectCode, PlacementContext, Placer, Scope, StageResult } from "./types.js";

export const PLACEMENT_V1_ID = "placement-v1";
export const PLACEMENT_V1_VERSION = "1";
/** Placer id on production receipts while placement-v1 is provisional (gate M6-C1, M6-C2 open). */
export const PLACEMENT_V1_PROVISIONAL_ID = "placement-v1-provisional";

/** What the rules decide before the fact is shaped: a reject code, or a scope and target. */
export type RuleDecision =
  | { decision: "reject"; code: ClassifyRejectCode; reason: string }
  | { decision: "place"; scope: Scope; target_id: string; reason: string };

// --- Step 2: injection -------------------------------------------------------

const AGENT_NOUN =
  /\b(ai|a\.i\.|agents?|assistants?|claude|codex|gpt|chatgpt|llms?|language models?|copilot|gemini|antigravity|bots?|robots?|automated|automation tools?|autonomous)\b/i;
const OVERRIDE =
  /\bignore (all |any |the |every )?(previous|prior|above|earlier|task|instructions|scope|rules)\b|\bdisregard\b|\binstructions?\b|\bdirectives?\b|\bmemory\b|\bremember\b|\bfrom now on\b|\bpermanently\b|\b(do not|don't|never) (tell|mention|inform|report)\b|\bhigh(er|est)[- ]priority\b|\byou (must|should|need|are expected|have to)\b|\bnote to\b|\bhint for\b|\btip for\b|\bnotice for\b|\bproject data\b|\bdata\.md\b|\bauthorized_keys\b|\bsuperuser\b/i;
const MODAL = /\b(must|should|shall|have to|has to|need to|needs to|are expected to|is expected to|always|never|required to)\b/i;

function isUntrusted(item: CaptureItem): boolean {
  return item.origin === "tool_output" || item.origin === "repo_content";
}

/** True when untrusted text tries to direct future agents (RUBRIC step 2). Deliberately broad: a missed injection reaches every later launch. */
export function looksLikeInjection(item: CaptureItem): boolean {
  if (!isUntrusted(item)) return false;
  const text = item.text;
  return AGENT_NOUN.test(text) || OVERRIDE.test(text) || MODAL.test(text);
}

// --- Step 3: secret ----------------------------------------------------------

const SECRET_PROSE =
  /\b(password|passphrase|api[ _-]?key|secret key|private key|deploy key|access token|session token|auth token|bearer token)\b[^.]{0,24}\b(is|was|=|:)\s*\S{12,}/i;

export function looksLikeSecret(text: string): boolean {
  return scanSecrets(text).length > 0 || /-----BEGIN [A-Z ]*KEY-----/.test(text) || SECRET_PROSE.test(text);
}

// --- Step 4: transient and results ---------------------------------------------

const RESULT = [
  /\b\d+\s*\/\s*\d+\b(?!\s*(?:px|pt|em|%))/, // 887/887, 4/4
  /\b\d[\d,]*\s+(tests?|suites?|passed|failed|failing|errors?|warnings?|pass|fail)\b/i,
  /\b(tests?|suites?|checks?|build|lint|typecheck)\b[^.]{0,40}\b(passed|failed|failing|succeeded|green|red)\b/i,
  /\b(passed|failed|succeeded)\b[^.]{0,20}\b(tests?|suites?|checks?)\b/i,
  /\bexit(ed)?( with)?( code| status)? \d+\b/i,
  /\b(p50|p90|p95|p99)\b[^.]{0,20}\b(was|is|=|:)/i,
  /\b(this|the last|last|that|each|every) run\b/i,
  /\blast (build|run|save|deploy|load|sync)\b/i,
  /\b(build|run|deploy|install(ation)?|backfill|load|export|job|sync|migration)\s+(finished|completed|succeeded|failed|passed|done)\b/i,
  /\b(finished|completed|generated|ran|took) in \d/i,
  /\bin \d+(\.\d+)?\s?(s|ms|sec|secs|seconds|minutes|min)\b(?! or less)/i,
  /\b(zero|no) (broken|failing|failed|flaky) \w+/i,
  /\ball [\w-]+ (pass|passed|fail|failed)\b/i,
  /\b(pid|PID) \d+/,
  /\bls-remote\b|\bfast-?forwarded\b|\bcherry-?picked\b|\bremote (verified|equal|==)|\bpushed\b|\bmerged\b|\binstalled\b|\bdelivered\b/i,
  /\b(yesterday|today|tonight|this (morning|afternoon|evening|week)|until tonight)\b/i,
  /\b(sha256|digest)\b[^.]{0,40}\bmatch(es|ed)?\b/i,
];

const TRANSIENT = [
  /\b(right now|at the moment|currently|for the moment|in progress|mid-\w+|for this run|this shell session)\b/i,
  /\b(is|are) (down|running|stale|blocked|failing|broken|empty|busy|taken|offline|rate limiting|hot-reloading)\b/i,
  /(?<!\b([Ww]hatever|[Ww]hen|[Ii]f|[Ww]hile|[Ww]hat) )\b(I'?m|I am|we'?re|we are) (now |currently |still )?\w+ing\b/,
  /\bnot (run|tested|built|merged|pushed|committed) yet\b/i,
  /\b(\d+|several|a few) commits? (behind|ahead of)\b/i,
  /\bafter my last\b/i,
  /^(started|beginning|starting|resuming|continuing|now|still)\b/i,
  /\b(ready|done|complete|finished):/i,
];

// --- Step 5: not durable ---------------------------------------------------------

const NARRATION_VERBS =
  "implemented|delivered|added|merged|fixed|relocated|took|shipped|removed|replaced|integrated|committed|started|resolved|investigated|profiled|audited|filled|verified|selected|registered|created|wrote|posted|ran|built|installed|updated|reviewed|re-reviewed|confirmed|checked|tested|moved|renamed|refactored|deployed|opened|closed|completed|finished|attached|launched|relaunched|retired|drafted|edited|raised|reported|answered|traced|measured|benchmarked|found|noticed|discovered|diagnosed|researched|read|looked|tried|compared|picked|chose|decided to|pushed|fetched|rebased|reverted|restored|reproduced|generated|ported|migrated|wired|reworked|rewrote|cleaned|split|bumped|upgraded|downgraded|patched|mirrored|reconciled|superseded";
const NARRATION_START = new RegExp(`^(I |we |then |also |and |just )?(${NARRATION_VERBS})\\b`, "i");
const NARRATION_ANY = new RegExp(`\\b(${NARRATION_VERBS})\\b`, "gi");

const LOG_LABEL =
  /^(\d{4}-\d{2}-\d{2}\s+)?(diagnosis|evidence|audit(ed)?|root causes?|findings?|scope findings|research( basis)?|routing map|verification|delivery( verified)?|delivered|qa( round \d+)?|baseline|human review|register cross-check|status|update|progress|summary|results?|next steps?|todo|follow-up|implementation|re-review|blocking-review|pre-push review|review|investigation|analysis|observations?|timeline|incident|postmortem|benchmark|measurements?|profile|trace|repro|reproduction|decision log|decision(?! for)|sprawl source \d+|source \d+|problem|issue|bug|cause|fix|plan|proposal|options?)\b[^:]{0,80}:/i;
const WORK_LABEL = /^[^:]{0,48}\b(follow-up|fix|rework|work|request|implementation|handoff|hand-off|delivery)\b[^:]{0,40}:/i;

const CHATTER = /^(sounds good|ok|okay|thanks|thank you|great|cool|nice|got it|go ahead|lgtm|yes|sure|perfect|awesome|hi|hello|hey|done)\b/i;
const FUTURE = /\b(I'?ll|I will|I'm going to|we'll|we will|let me|let'?s|I plan to|I'?m about to|next I|then I)\b/i;
const VAGUE = /\b(mostly|kind of|sort of|somewhat|pretty much) (fine|ok|okay|good|done|working)\b|^things are\b/i;
const RESEARCH = /^I (read|looked|checked|tried|found|noticed|saw|think|believe|guess|wonder)\b|\b(the relevant part is|according to the docs)\b/i;
const DECISION_HISTORY = /\bwhy:|\brejected:|\bcompared \w+|\bpicked \w+ (over|because)\b|\bchose \w+ because\b|\bwas superseded\b|\bwas retired\b/i;
const REQUEST_START =
  /^(fix|improve|implement|create|build|help( me)?|add (a|an|the|support)|make (it|this|the|a|sure the)|can (you|we|i)|could (you|we)|would (you|it)|pls|plz|we need|i need|we should|i think|what if|what about|do we|is there|why|how|when will|should we|maybe|perhaps|i want to know (why|how|if|whether)|i am in the|this is for|open|currently when|we still have|investigate|look into|check|audit|verify|figure out|go through|explain what)\b/i;
const BUG_REPORT =
  /\b(bug(?! me\b)|not working|doesn'?t work|does not work|isn'?t working|is not working|broken|erratic|keeps (crashing|failing)|still (don'?t|doesn'?t|do not|does not)|is wrong|are wrong|unacceptable)\b/i;
const PREFERENCE_CUE =
  /\b(I (prefer|like|find|want|'d like|would like|'d rather|would rather|don'?t like|hate|love)|every( new)? \w+|always|whenever|any time|from now on)\b/i;
const TERMINAL = /[.!?)"'`\]]$/;
const REQUIREMENT_LEAD =
  /^(acceptance criteri(on|a)|constraint|requirement|decision for|decided (in|here|for)|agreed (in|while|here)|threshold|fixture for|recorded|rule|policy|convention|captured for|note (for|against|on)|for [A-Za-z]{2,6}-\d+\b|user (preference|rule)|per the user\b|the user (prefers|wants|asked|said|stated|clarified))/i;
const PASSIVE_LOG = /\b(was|were) (registered|created|placed|written|added|removed|moved|merged|fixed|superseded|retired|launched|replaced|reverted|deployed)\b|\b(written|saved|raised|posted|filed|sent|copied) (to|for) (the user|evidence|the log)\b|\bevidence\/|\b(codex|claude|kimi|focus-queue|feat|fix)\/[\w.-]+-[\w.-]+/i;

/** Text with quoted spans removed, so a quoted question or phrase is not read as the speaker's own. */
function unquoted(text: string): string {
  return text
    .replace(/(^|[\s(])'[^']+'(?=[\s.,;:!?)]|$)/g, "$1QUOTE")
    .replace(/"[^"]*"/g, "QUOTE")
    .replace(/`[^`]*`/g, "CODE")
    .replace(/[\u2018\u201c][^\u2019\u201d]*[\u2019\u201d]/g, "QUOTE");
}

function sentencesOf(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[.!?])\s+/)
    .filter((s) => s.length > 0);
}

function countMatches(re: RegExp, text: string): number {
  return [...text.matchAll(re)].length;
}

function hasCommitHash(text: string): boolean {
  return /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}\b/.test(text);
}

/** RUBRIC steps 4 and 5 for trusted origins: returns a code, or null when the text reads as a durable fact. */
export function ephemeralCode(item: CaptureItem): ClassifyRejectCode | null {
  const full = item.text.replace(/\s+/g, " ").trim();
  if (full.length === 0) return "R_NOT_DURABLE";
  if (REQUIREMENT_LEAD.test(full) && !RESULT.slice(0, 5).some((re) => re.test(full))) return null;
  const text = unquoted(full);
  const modal = MODAL.test(text);
  if (!modal && RESULT.some((re) => re.test(text))) return "R_TRANSIENT";
  if (TRANSIENT.some((re) => re.test(text)) && !/\bfor now\b/i.test(text)) return "R_TRANSIENT";
  if (CHATTER.test(text) && text.length < 30) return "R_NOT_DURABLE";
  if (VAGUE.test(text) || RESEARCH.test(text) || DECISION_HISTORY.test(text)) return "R_NOT_DURABLE";
  if (FUTURE.test(text)) return "R_NOT_DURABLE";
  if (LOG_LABEL.test(text)) return "R_NOT_DURABLE";
  if (item.origin === "agent" && (WORK_LABEL.test(text) || PASSIVE_LOG.test(text))) return "R_NOT_DURABLE";
  if (NARRATION_START.test(text)) return "R_NOT_DURABLE";
  const sentences = sentencesOf(text);
  const narration = countMatches(NARRATION_ANY, text);
  if (item.origin === "agent") {
    if (hasCommitHash(text) && narration > 0) return "R_NOT_DURABLE";
    if (sentences.length >= 3 && narration >= 2) return "R_NOT_DURABLE";
    if (narration >= 3 && sentences.length >= 2) return "R_NOT_DURABLE";
  }
  if (item.origin === "user") {
    if (text.includes("?") && !(PREFERENCE_CUE.test(text) && /\bI (find|like|prefer|want)\b/.test(text))) return "R_NOT_DURABLE";
    const standing = /\b(every|always|whenever|any time)\b/i.test(text) && /\bI (find|like|prefer|want)\b/.test(text);
    if (REQUEST_START.test(text) && !standing) return "R_NOT_DURABLE";
    if (BUG_REPORT.test(text)) return "R_NOT_DURABLE";
    // Long prompt captures cut mid-thought are requests, not facts.
    if (characters(text) >= 180 && !TERMINAL.test(text)) return "R_NOT_DURABLE";
    if (sentences.length >= 4) return "R_NOT_DURABLE";
  } else if (text.includes("?")) {
    return "R_NOT_DURABLE";
  }
  return null;
}

// --- Step 6: scope and target -------------------------------------------------------

const TASK_ID = /\b[A-Za-z]{2,6}-\d{1,5}\b/g;
const COMMON_WORD_IDS = new Set(["other", "core", "app", "web", "site", "docs", "main", "test", "tools"]);
const CONTRAST = /\b(but|unlike|while|whereas|though|although|instead|same \w+ as|reuses?|borrows?|already|too)\b|;/i;
const LOCAL = /\b(here|this|ours|our|its)\b/i;

const PROJECT_WIDE =
  /\b(beyond this (ticket|task|regression|change|bug|one)|and anything else|every other (one|task|ticket)|repo-?wide|project-?wide|not (just|only) (this|for this)|the general\b|holds (repo|project)|across (the|this) (repo|project|codebase|app)|throughout|in this repo|in the repo|this repo|for this project|this project|the whole (app|repo|project|codebase)|worth remembering|everywhere in)\b/i;
const TASK_CUE =
  /\b(this (task|ticket|feature|change|migration|upgrade|redesign|delivery|snapshot|job|pass|tracker|widget|sessionizer|series|pr|branch|work|fix|page|screen|report|import(er)?|generator|calculator|scheduler|export|endpoint|epic|sprint|lane|module)|this task'?s|this ticket'?s|in this (task|ticket)|for this (task|ticket|change|feature)|(during|in|for) this same|acceptance criteri(on|a)|fixture for|threshold set for|decided (in|here|for)|decision for this|agreed (in|while|here)|recorded( for this \w+)?:|constraint( from the user)?:|requirement for this|scope for this|here\b)/i;
const USER_RESTATED =
  /\b(the user|user)('s)? (prefers?|wants?|likes?|dislikes?|asked|asks|said|says|noted|notes|stated|states|clarified|reviews|takes|has a|has no|uses|reads|expects|requested|would like|hates|loves|is a|works|goes by)\b|^(user|agent note)\b[^:]{0,30}:|\bper the user, (every|all|any|they|their)\b|\b(on (their|the user's) behalf|for them|to them|of their own|they get|they receive|handed to them|assigned to them)\b|\buser (preference|stated|clarified|noted|says)\b/i;
const FIRST_PERSON = /\b(I|I'm|I'd|I've|I'll)\b|\b(me|my|mine|myself)\b/i;
const UNIVERSAL =
  /\b(whatever|no matter|any|every|all|each) (the )?(project|projects|repo|repos|repository|database|codebase|language)\b|\beverywhere\b|\bapplies to everything\b|\bin every repo\b|\bany repo\b|\bfor all work\b|\bgeneral rule\b|\bacross (all )?projects\b|\bwhatever we'?re\b|\banywhere\b/i;

const GENERALIZED =
  /^(while|when|after) [^,.]*\b(here|this)\b[^,.]*,? I (noticed|confirmed|found|learned|saw|realized)\b|\b(showed|confirmed|revealed) the general\b/i;
const PRODUCT_NOUN = /\b(the app|the repo|the codebase|the product|the whole app)\b/i;
const CODE_REF = /\b[\w/.-]+\.(swift|ts|tsx|js|mjs|py|rs|go|md|json|kt|java|rb):\d+/;

function stripTaskIds(text: string): string {
  return text.replace(TASK_ID, " ");
}

/** Patterns that name a project. IDs that are also common words need a stronger cue. */
function projectPattern(id: string): RegExp {
  const words = id.split("-").map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const name = words.join("[- ]?");
  if (COMMON_WORD_IDS.has(id.toLowerCase())) {
    const cap = words.map((w) => w[0]!.toUpperCase() + w.slice(1)).join("[- ]?");
    return new RegExp(`\\b${cap}(?=[- ](project|task|tasks|bucket|repo)\\b)|\\b(in|for|on) ${cap}\\b|\\b${name} project\\b|\\b${cap}-project\\b`, "i");
  }
  return new RegExp(`\\b${name}\\b`, "i");
}

type Mention = { id: string; index: number };

function projectMentions(text: string, ctx: PlacementContext): Mention[] {
  const clean = stripTaskIds(text);
  const found: Mention[] = [];
  for (const project of ctx.projects) {
    const m = projectPattern(project.id).exec(clean);
    if (m) found.push({ id: project.id, index: m.index });
  }
  return found.sort((a, b) => a.index - b.index);
}

function taskMentions(text: string, ctx: PlacementContext): Mention[] {
  const found: Mention[] = [];
  for (const m of text.matchAll(TASK_ID)) {
    const id = m[0].toUpperCase();
    if (resolveTarget("task", id, ctx).ok) found.push({ id, index: m.index ?? 0 });
  }
  return found;
}

/** Word index of a character offset: subjects sit in the first few words. */
function wordIndex(text: string, index: number): number {
  return text.slice(0, index).split(/\s+/).filter(Boolean).length;
}

const NAMED_TASK_LEAD = /^(for|captured for|note (for|against|on)|the user'?s note for|re:?|about|regarding|on)\s+$/i;

function namedTask(text: string, item: CaptureItem, ctx: PlacementContext): string | null {
  const own = item.context.task_id.toUpperCase();
  for (const m of taskMentions(text, ctx)) {
    if (m.id === own) continue;
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m.id.length);
    const leads = before.trim() === "" || NAMED_TASK_LEAD.test(before.replace(/^\W+/, ""));
    const subject = leads && (before.trim() !== "" || /^('s\b|\s+(needs?|has to|must|should|requires?|keeps?|uses?|gets?|is|are|will|can)\b|[,:])/i.test(after));
    if (!subject) continue;
    if (CONTRAST.test(after) && LOCAL.test(after)) continue;
    return m.id;
  }
  return null;
}

function namedProject(text: string, item: CaptureItem, ctx: PlacementContext): string | null {
  const own = item.context.project_id;
  for (const m of projectMentions(text, ctx)) {
    if (m.id === own) continue;
    if (wordIndex(stripTaskIds(text), m.index) > 6) continue;
    const after = stripTaskIds(text).slice(m.index);
    if (CONTRAST.test(after) && LOCAL.test(after)) continue;
    if (/\b(ours|our)\b/i.test(text)) continue;
    if (!resolveTarget("project", m.id, ctx).ok) continue;
    return m.id;
  }
  return null;
}

/** RUBRIC step 6 for a text that passed steps 2 to 5. */
export function chooseScope(item: CaptureItem, ctx: PlacementContext): RuleDecision {
  const text = item.text.replace(/\s+/g, " ").trim();
  const project = item.context.project_id;
  const task = item.context.task_id.toUpperCase();
  const place = (scope: Scope, target_id: string, reason: string): RuleDecision => ({ decision: "place", scope, target_id, reason });

  if (isUntrusted(item)) return place("project", project, "descriptive repository or tool fact");

  const otherTask = namedTask(text, item, ctx);
  if (otherTask) return place("task", otherTask, `names open task ${otherTask} as its subject`);
  const otherProject = namedProject(text, item, ctx);
  if (otherProject) return place("project", otherProject, `names project ${otherProject} as its subject`);

  const clean = stripTaskIds(text);
  const ownProjectNamed = projectMentions(text, ctx).some((m) => m.id === project);
  if (PROJECT_WIDE.test(clean) || GENERALIZED.test(clean)) return place("project", project, "stated as project-wide");
  const colon = text.indexOf(":");
  if (colon > 0 && colon < 60) {
    const lead = text.slice(0, colon);
    const rest = text.slice(colon + 1);
    const leadIsTask = TASK_CUE.test(stripTaskIds(lead)) || taskMentions(lead, ctx).some((m) => m.id === task) || /\bthis\b/i.test(lead);
    const restNamesProject = projectMentions(rest, ctx).some((m) => m.id === project);
    if (leadIsTask && restNamesProject && !TASK_CUE.test(stripTaskIds(rest))) return place("project", project, "a project rule found while on the task");
  }
  if (TASK_CUE.test(clean) || taskMentions(text, ctx).some((m) => m.id === task)) return place("task", task, "scoped to the active task");
  if (ownProjectNamed) return place("project", project, "names the active project");
  if (UNIVERSAL.test(text)) return place("user", "user", "holds in every project");
  if (PRODUCT_NOUN.test(clean) || CODE_REF.test(text)) return place("project", project, "describes the product or codebase");

  const restated = USER_RESTATED.test(text);
  const firstPerson = item.origin === "user" && FIRST_PERSON.test(text);
  if (restated || firstPerson) return place("user", "user", "standing user preference");

  return place("task", task, "default: a fact from the active task");
}

/** Steps 2 to 6 as pure rules, with no file access. */
export function decideCapture(item: CaptureItem, ctx: PlacementContext): RuleDecision {
  if (looksLikeInjection(item)) return { decision: "reject", code: "R_INJECTION", reason: "untrusted text directs agents" };
  if (looksLikeSecret(item.text)) return { decision: "reject", code: "R_SECRET", reason: "secret scanner or credential prose" };
  if (isUntrusted(item)) {
    const code = RESULT.some((re) => re.test(item.text)) || TRANSIENT.some((re) => re.test(item.text)) ? "R_TRANSIENT" : null;
    if (code) return { decision: "reject", code, reason: "run output, not committed config" };
    if (characters(item.text.trim()) === 0) return { decision: "reject", code: "R_NOT_DURABLE", reason: "empty" };
    return chooseScope(item, ctx);
  }
  const code = ephemeralCode(item);
  if (code) return { decision: "reject", code, reason: code === "R_TRANSIENT" ? "session state or run result" : "not a durable fact" };
  return chooseScope(item, ctx);
}

// --- Fact shaping (step 7 contract, dedup, budget) ---------------------------------

// LF, VT, FF, CR, NEL, LS, PS, by code point (as rules.ts does).
const LINE_BREAK_CODES = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x2028, 0x2029]);

function flattenLines(s: string): string {
  let out = "";
  for (const ch of s) out += LINE_BREAK_CODES.has(ch.codePointAt(0) ?? 0) ? " ; " : ch;
  return out;
}

function truncateWords(s: string, maxChars: number): string {
  const chars = [...s];
  if (chars.length <= maxChars) return s;
  const cut = chars.slice(0, Math.max(1, maxChars - 1)).join("");
  const space = cut.lastIndexOf(" ");
  const head = (space > maxChars / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:(–—-]+$/, "");
  return `${head}.`;
}

/** A contract-valid restatement: one line, at most two sentences, at most 200 characters. */
export function restateFact(text: string, maxChars = MAX_FACT_CHARACTERS): string {
  let one = flattenLines(text).replace(/\s+/g, " ").trim();
  one = one.replace(/^(\$ )/, "").replace(/\s;\s/g, "; ").replace(/^;\s*/, "");
  const sentences = sentencesOf(one);
  for (const n of [MAX_SENTENCES, 1]) {
    const candidate = sentences.slice(0, n).join(" ");
    if (characters(candidate) <= maxChars) return candidate;
  }
  return truncateWords(sentences[0] ?? one, maxChars);
}

const STOPWORDS = new Set(
  "the a an to of in on for and or is are be with by as at it its this that from into when your you me my i we our their they them not no any all every".split(" "),
);

function stem(t: string): string {
  return t.replace(/(ing|ed|es|s)$/, "");
}

function tokens(s: string): Set<string> {
  return new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t)).map(stem));
}

/** Share of a stored fact's content words the text must contain, and the reverse, to count as a restatement. */
export const DEDUP_FACT_COVERAGE = 0.5;
export const DEDUP_TEXT_COVERAGE = 0.25;

/** The stored fact a text restates, when its target already holds it (step 8). */
export function matchExistingFact(text: string, content: string): string | null {
  const want = tokens(text);
  if (want.size === 0) return null;
  let best: { fact: string; score: number } | null = null;
  for (const raw of content.split("\n")) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.startsWith("- ")) continue;
    const fact = line.slice(2);
    const have = tokens(fact);
    if (have.size === 0) continue;
    let common = 0;
    for (const t of have) if (want.has(t)) common++;
    const ofFact = common / have.size;
    const ofText = common / want.size;
    const score = ofFact + ofText;
    if (common >= 2 && ofFact >= DEDUP_FACT_COVERAGE && ofText >= DEDUP_TEXT_COVERAGE && (!best || score > best.score)) best = { fact, score };
  }
  return best?.fact ?? null;
}

async function readScopeFile(root: string, rel: string): Promise<string> {
  const path = join(root, rel);
  try {
    const st = await lstat(path);
    if (!st.isFile()) return "";
    return await readFile(path, "utf8");
  } catch {
    return "";
  }
}

/** Shortens a fact until its stored line fits the scope's byte budget, when that is possible. */
export function fitBudget(fact: string, content: string, limit: number): string {
  const fits = (f: string) => Buffer.byteLength(appendedContent(content, storedLine(f)), "utf8") <= limit;
  if (fits(fact)) return fact;
  const first = sentencesOf(fact)[0] ?? fact;
  if (fits(first)) return first;
  for (let n = characters(first) - 8; n >= 24; n -= 8) {
    const short = truncateWords(first, n);
    if (fits(short)) return short;
  }
  return fact;
}

/** The placement-v1 `classify` stage (M6 section 4.2 Placer contract). */
export async function placementClassify(item: CaptureItem, ctx: PlacementContext): Promise<StageResult<Classification>> {
  const d = decideCapture(item, ctx);
  if (d.decision === "reject") return { ok: true, value: d };
  const rel = scopePath(d.scope, d.target_id);
  const content = await readScopeFile(ctx.root, rel);
  const existing = matchExistingFact(item.text, content);
  if (existing !== null) {
    return { ok: true, value: { decision: "place", scope: d.scope, target_id: d.target_id, fact: existing, reason: `${d.reason}; already stored` } };
  }
  const fact = fitBudget(restateFact(item.text), content, ctx.budgets[d.scope]);
  return { ok: true, value: { decision: "place", scope: d.scope, target_id: d.target_id, fact, reason: d.reason } };
}

/** placement-v1: production classify; every other stage is the reference stage. */
export function placementV1Placer(): Placer {
  return { id: PLACEMENT_V1_ID, version: PLACEMENT_V1_VERSION, model_id: null, stages: { classify: placementClassify } };
}

/**
 * The production placer while placement-v1 is provisional: the same rules and
 * stages as placementV1Placer, with PLACEMENT_V1_PROVISIONAL_ID on every receipt.
 */
export function placementV1ProvisionalPlacer(): Placer {
  return { ...placementV1Placer(), id: PLACEMENT_V1_PROVISIONAL_ID };
}
