// M19 canvas model (KAI-116, docs/modules/m19-canvas.md): the pure parts shared by kairosd, the
// CLI and the renderer. Ported from Focus Queue's UICanvas (FocusQueueCore/UICanvas.swift): the
// viewport presets, feedback item and edit normalization, the one-line summaries, and honest
// presence keep FQ's names and wording, so an agent's ui-canvas loop ports by swapping the command.
// No Node or DOM imports: the renderer bundles this file.

export { canvasNextStep } from "./canvas-feedback.js";
export type CanvasViewport = { preset: string; width: number; height: number };
export type CanvasItemKind = "chat" | "edits" | "finish";
export type CanvasPresence = "waiting" | "listening" | "thinking" | "typing" | "queued" | "ended";
export type CanvasAnchor = { selector: string; tag: string; snippet: string; size?: { width: number; height: number } };
export type CanvasLibrary = { status: "committed" | "pending" | "failed"; artifact_id: string | null; reason: string | null; at: string };

export type CanvasFeedbackItem = {
  id: string;
  kind: CanvasItemKind;
  text: string;
  at: string;
  anchor?: CanvasAnchor;
  pendingEdits?: string[];
  editCount?: number;
  edits?: Record<string, unknown>[];
  viewport?: CanvasViewport;
  exportPath?: string;
  editsPath?: string;
  library?: CanvasLibrary;
};

export type CanvasChatEntry = { role: "user" | "agent"; kind: CanvasItemKind; text: string; at: string };

export type CanvasSessionFile = {
  key: string;
  file: string;
  task_id: string;
  task_key: string;
  title: string;
  viewport: string;
  status: "open" | "feedback" | "ended";
  ended_by: "user" | "agent" | null;
  created_at: string;
  updated_at: string;
  revision: number;
  chat: CanvasChatEntry[];
  pending: CanvasFeedbackItem[];
  feedback_counter: number;
  delivered_through: number;
  agent_name: string | null;
  activity: { state: "thinking" | "typing"; at: string } | null;
  library: CanvasLibrary | null;
};

/**
 * A session as KSP returns it: the file plus kairosd's in-memory presence and the revision of
 * its draft (KAI-119; 0 when there is none).
 */
export type CanvasSessionView = CanvasSessionFile & { presence: CanvasPresence; draft_revision: number };

/** Which surface autosaved a draft (KAI-119). */
export type CanvasDraftSurface = "desktop" | "browser" | "phone";
export const DRAFT_SURFACES: ReadonlySet<string> = new Set(["desktop", "browser", "phone"]);

/**
 * The work in progress on one canvas that has not reached the agent yet (KAI-119): the in-page
 * edits (replayed on load), the viewport, and the message being typed. kairosd stores it at
 * tasks/<KEY>/canvas/<key>.draft.json; every surface autosaves to it and restores from it, and a
 * feedback of kind edits or finish deletes it. Last writer wins; `revision` never goes back.
 */
export type CanvasDraft = {
  edits: Record<string, unknown>[];
  viewport: string;
  note: string;
  artifact_sha256: string | null;
  revision: number;
  updated_at: string;
  surface: CanvasDraftSurface;
};

export const CANVAS_LIMITS = Object.freeze({
  /** FQ FileReadLimits.canvasArtifactBytes and UICanvasStore.maximumSnapshotBytes. */
  artifactBytes: 6 * 1024 * 1024,
  snapshotBytes: 6 * 1024 * 1024,
  /** A finish or edits upload: the snapshot plus its edit log, as JSON. */
  uploadBytes: 8 * 1024 * 1024,
  /** Decoded bytes per canvas.read page or canvas.upload chunk (base64 fits a KSP control frame). */
  pageBytes: 147_456,
  maxChunks: 64,
  textChars: 4_000,
  titleChars: 120,
  agentNameChars: 60,
  chatKept: 200,
  chatReturned: 50,
  pendingKept: 200,
  editsKept: 500,
  pendingEditsKept: 60,
  pendingEditChars: 240,
  /** Long polls answer within this many ms; clients loop. */
  waitMs: 20_000,
});

/** Draft limits (KAI-119): edits as normalizeEdits keeps them, the note as a feedback text. */
export const DRAFT_LIMITS = Object.freeze({ editsKept: 500, noteChars: 4_000 });

export type DraftInput = { edits?: unknown; viewport?: unknown; note?: unknown; artifact_sha256?: unknown; surface?: unknown };

/**
 * The stored form of a draft put, or a reason it is refused. Edits go through normalizeEdits
 * (at most 500), the note is clipped to 4,000 code points, the viewport must parse
 * (parseViewport) and is stored as its spec, and the artifact hash is 64 lowercase hex or null.
 * `revision` and `updated_at` are the caller's to stamp.
 */
export function normalizeDraft(input: DraftInput): { ok: true; draft: Omit<CanvasDraft, "revision" | "updated_at"> } | { ok: false; reason: string } {
  const viewport = typeof input.viewport === "string" ? parseViewport(input.viewport) : null;
  if (viewport === null) return { ok: false, reason: "viewport must be mobile, desktop, custom, or WxH" };
  const surface = input.surface;
  if (typeof surface !== "string" || !DRAFT_SURFACES.has(surface)) return { ok: false, reason: "surface must be desktop, browser, or phone" };
  const sha = input.artifact_sha256;
  if (sha !== null && sha !== undefined && (typeof sha !== "string" || !/^[0-9a-f]{64}$/.test(sha))) return { ok: false, reason: "artifact_sha256 must be 64 lowercase hex characters or null" };
  return {
    ok: true,
    draft: {
      edits: normalizeEdits(Array.isArray(input.edits) ? input.edits : []).slice(0, DRAFT_LIMITS.editsKept),
      viewport: viewportSpec(viewport),
      note: clip(typeof input.note === "string" ? input.note : "", DRAFT_LIMITS.noteChars),
      artifact_sha256: typeof sha === "string" ? sha : null,
      surface: surface as CanvasDraftSurface,
    },
  };
}

/** The next draft revision: above the last one, and above every earlier one even after a clear (wall-clock ms). */
export function nextDraftRevision(previous: number, now: number): number {
  return Math.max(previous + 1, Math.trunc(now));
}

/** FQ UICanvasStore expiries, in ms. */
export const CANVAS_TIMING = Object.freeze({
  listenerExpiryMs: 30_000,
  typingExpiryMs: 10_000,
  thinkingExpiryMs: 300_000,
  viewerExpiryMs: 15_000,
});

/** CSS pixel presets shared with ECC's and FQ's canvas. Desktop fills the stage and uses these only as a fallback. */
export const VIEWPORT_PRESETS: Readonly<Record<"mobile" | "desktop" | "custom", CanvasViewport>> = Object.freeze({
  mobile: { preset: "mobile", width: 393, height: 852 },
  desktop: { preset: "desktop", width: 1440, height: 900 },
  custom: { preset: "custom", width: 1280, height: 800 },
});
export const VIEWPORT_MIN = 100;
export const VIEWPORT_MAX = 20_000;

/** Parses `mobile`, `desktop`, `custom`, or exact `WxH` (each side 100 to 20,000); null for anything else. */
export function parseViewport(spec: string): CanvasViewport | null {
  const text = spec.trim().toLowerCase();
  if (text === "mobile" || text === "desktop" || text === "custom") return { ...VIEWPORT_PRESETS[text] };
  const match = /^([0-9]{1,6})x([0-9]{1,6})$/.exec(text);
  if (match === null) return null;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < VIEWPORT_MIN || width > VIEWPORT_MAX || height < VIEWPORT_MIN || height > VIEWPORT_MAX) return null;
  return { preset: "custom", width, height };
}

/** The stored viewport string for a parsed spec: a preset name or `WxH`. */
export function viewportSpec(viewport: CanvasViewport): string {
  return viewport.preset === "custom" && (viewport.width !== VIEWPORT_PRESETS.custom.width || viewport.height !== VIEWPORT_PRESETS.custom.height)
    ? `${viewport.width}x${viewport.height}`
    : viewport.preset;
}

/** FQ UICanvasEditSummary.editKinds. */
export const EDIT_KINDS: ReadonlySet<string> = new Set(["text", "resize", "move", "nudge", "remove", "style", "input", "transform", "group"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Keeps only well-formed edits of known kinds and strips editor-private keys (`_` prefix). */
export function normalizeEdits(edits: readonly unknown[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const edit of edits) {
    if (!isRecord(edit)) continue;
    const kind = edit["kind"];
    const selector = edit["selector"];
    if (typeof kind !== "string" || !EDIT_KINDS.has(kind) || typeof selector !== "string" || selector === "") continue;
    out.push(Object.fromEntries(Object.entries(edit).filter(([key]) => !key.startsWith("_"))));
    if (out.length >= CANVAS_LIMITS.editsKept) break;
  }
  return out;
}

const str = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): string | null => (typeof value === "number" && Number.isFinite(value) ? String(Math.trunc(value)) : null);

/** One line per edit, matching ECC's and FQ's wording. */
export function summarizeEdit(edit: Record<string, unknown>): string {
  const selector = str(edit["selector"]) ?? "";
  const tag = str(edit["tag"]);
  const snippet = str(edit["snippet"]) ?? "";
  const label = snippet === "" ? "" : `"${[...snippet].slice(0, 48).join("")}${[...snippet].length > 48 ? "…" : ""}"`;
  const target = [selector, tag === null ? "" : `<${tag}>`, label].filter((part) => part !== "").join(" ");
  const stale = edit["stale"] === true ? " (could not be re-applied after the last reload)" : "";
  switch (edit["kind"]) {
    case "transform":
      return `${({ move: "moved", scale: "scaled", rotate: "rotated" } as Record<string, string>)[str(edit["action"]) ?? ""] ?? "transformed"} ${Array.isArray(edit["targets"]) ? edit["targets"].length : 1} components${stale}`;
    case "group":
      return `${edit["action"] === "ungroup" ? "ungrouped" : "grouped"} ${Array.isArray(edit["targets"]) ? edit["targets"].length : 1} components${stale}`;
    case "text":
      return `text of ${target}: "${str(edit["before"]) ?? ""}" → "${str(edit["after"]) ?? ""}"${stale}`;
    case "resize": {
      const size = [num(edit["width"]) === null ? null : `${num(edit["width"])}px wide`, num(edit["height"]) === null ? null : `${num(edit["height"])}px tall`].filter((p) => p !== null).join(", ");
      const before = isRecord(edit["before"]) && (edit["before"]["width"] !== undefined || edit["before"]["height"] !== undefined)
        ? ` (was ${num(edit["before"]["width"]) ?? "?"}×${num(edit["before"]["height"]) ?? "?"})`
        : "";
      return `resized ${target} to ${size}${before}${stale}`;
    }
    case "move": {
      const from = isRecord(edit["from"]) ? edit["from"] : {};
      const to = isRecord(edit["to"]) ? edit["to"] : {};
      return `moved ${target} from ${str(from["parent"]) ?? "its parent"}[${num(from["index"]) ?? "?"}] to ${str(to["parent"]) ?? "its parent"}[${num(to["index"]) ?? "?"}]${stale}`;
    }
    case "nudge":
      return `nudged ${target} by ${num(edit["dx"]) ?? "0"}px, ${num(edit["dy"]) ?? "0"}px${stale}`;
    case "remove":
      return `removed ${target}${stale}`;
    case "input": {
      if (typeof edit["after"] === "boolean") return `${edit["after"] ? "checked" : "unchecked"} ${target}${stale}`;
      let value: string;
      if (edit["inputType"] === "password") value = "••••••";
      else if (Array.isArray(edit["after"])) value = `"${edit["after"].filter((v): v is string => typeof v === "string").join(", ")}"`;
      else value = `"${str(edit["after"]) ?? ""}"`;
      return `filled in ${target} with ${value}${stale}`;
    }
    case "style": {
      const property = str(edit["property"]) ?? "style";
      const before = str(edit["before"]) || "unset";
      const after = str(edit["after"]);
      return after !== null ? `set ${property} on ${target} to ${after} (was ${before})${stale}` : `removed ${property} from ${target} (was ${before})${stale}`;
    }
    default:
      return "";
  }
}

/** The transcript line for a queued item (FQ UICanvasEditSummary.chatLine). */
export function chatLine(item: Pick<CanvasFeedbackItem, "kind" | "text" | "editCount" | "anchor">): string {
  if (item.kind === "finish" || item.kind === "edits") {
    const count = item.editCount ?? 0;
    const noun = `edit${count === 1 ? "" : "s"}`;
    const base = item.kind === "finish" ? `Saved and finished with ${count} ${noun}` : `Applied ${count} ${noun} to the preview`;
    return item.text === "" ? base : `${base}: ${item.text}`;
  }
  if (item.anchor !== undefined) return `[${item.anchor.snippet === "" ? item.anchor.selector : item.anchor.snippet}] ${item.text}`;
  return item.text;
}

/** Truncates to `max` code points. */
export function clip(text: string, max: number): string {
  const points = [...text];
  return points.length <= max ? text : points.slice(0, max).join("");
}

export type PresenceInput = {
  session: Pick<CanvasSessionFile, "status" | "activity" | "pending">;
  /** Awaits parked right now. */
  parked: number;
  /** When the last await returned, in ms since the epoch; null if none. */
  lastListenerAt: number | null;
  now: number;
};

/** FQ's honest presence: a silent or departed listener is not listening. */
export function presenceOf({ session, parked, lastListenerAt, now }: PresenceInput): CanvasPresence {
  if (session.status === "ended") return "ended";
  const activityAge = session.activity === null ? null : now - Date.parse(session.activity.at);
  if (session.activity?.state === "typing" && activityAge !== null && activityAge < CANVAS_TIMING.typingExpiryMs) return "typing";
  if (parked > 0) return "listening";
  if (session.activity?.state === "thinking" && activityAge !== null && activityAge < CANVAS_TIMING.thinkingExpiryMs) return "thinking";
  if (lastListenerAt !== null && now - lastListenerAt < CANVAS_TIMING.listenerExpiryMs) return "listening";
  return session.pending.length > 0 ? "queued" : "waiting";
}

export function presenceLabel(presence: CanvasPresence, agent: string): string {
  switch (presence) {
    case "waiting": return `${agent} not connected`;
    case "listening": return `${agent} listening`;
    case "thinking": return `${agent} is working…`;
    case "typing": return `${agent} is typing…`;
    case "queued": return `queued for ${agent}`;
    case "ended": return "session ended";
  }
}

/** The item number of an `fb-<n>` id, or 0. */
export function itemNumber(id: string): number {
  const match = /^fb-([1-9][0-9]{0,9})$/.exec(id);
  return match === null ? 0 : Number(match[1]);
}

/** The display title: the session title, else the artifact's file name. */
export function displayTitle(session: Pick<CanvasSessionFile, "title" | "file">): string {
  if (session.title !== "") return session.title;
  const parts = session.file.split("/").filter((p) => p !== "");
  return parts.length === 0 ? session.file : parts[parts.length - 1]!;
}

/** Edit exports sit next to the artifact, named like ECC's: `<base>.edited.<ext>` and `<base>.edits.json`. */
export function exportPaths(artifact: string): { html: string; edits: string } {
  const slash = artifact.lastIndexOf("/");
  const dir = artifact.slice(0, slash + 1);
  const name = artifact.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1) : "html";
  return { html: `${dir}${base}.edited.${ext}`, edits: `${dir}${base}.edits.json` };
}
