// KAI-115: the task library panel (M18 artifact viewer over the M7 library, docs/modules/m7-library.md
// section 9). Resources belong to the project (migration 0018). Opened from a task, the panel
// shows the task's view: its module's design file, its module's resources, the project-wide ones,
// and what it committed elsewhere; "Project" switches to the whole project's library. Each section
// lists artifacts with size, short hash, retention class, provenance, and verification; a hash
// mismatch or missing blob renders flagged and is never previewed. Links follow in recorded
// order. Export writes the bundle of what is shown and shows its validation.
import { useCallback, useEffect, useRef, useState } from "react";
import { useBridge } from "../bridge.js";
import { type Artifact, type DesignDoc, exportLibrary, type ExportResult, type LibraryLink, type LibraryListing, type LibraryTarget, listLibrary, readArtifact, type Verification } from "../api/library.js";
import { useWorkbenchIntents } from "../workbench/intents.js";
import { formatBytes } from "./evidence.js";
import { flagOf, previewMode, provenance, RETENTION_HINTS, scopeLabel, scopeSections, shortHash } from "./library.js";
import { MarkdownView } from "./MarkdownView.js";

type ListState = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; listing: LibraryListing };
type Preview = { phase: "loading" } | { phase: "error"; message: string } | { phase: "ready"; artifact: Artifact; verification: Verification; bytes: Uint8Array | null };
type ExportState = { phase: "idle" } | { phase: "running" } | { phase: "done"; result: ExportResult } | { phase: "error"; message: string };

const message = (error: unknown) => (error as Error)?.message ?? String(error);

/** Pure list: design files, then one section per scope with rows, metadata, and flags, then links. Also used by the static tests and the phone. */
export function LibraryList(props: { listing: LibraryListing; selected: string | null; onSelect: (artifact: Artifact) => void; onOpenDesign?: (doc: DesignDoc) => void }) {
  const { listing } = props;
  const sections = scopeSections(listing);
  const links = listing.links;
  const designs = listing.design_docs;
  const own = listing.task?.task_id ?? null;
  if (sections.length === 0 && links.length === 0 && designs.length === 0) {
    return <div className="pane-empty">Nothing in this library yet. Agents add files with <code>kairos library commit</code>; they belong to the project, or to one of its modules.</div>;
  }
  return (
    <ul className="lib-list">
      {designs.length > 0 ? <li key="h:design" className="viewer-ev-heading">Design docs <span className="muted">{designs.length}</span></li> : null}
      {designs.map((d) => (
        <li key={`d:${d.module_id}`}>
          <button type="button" className="lib-row" disabled={props.onOpenDesign === undefined} onClick={() => props.onOpenDesign?.(d)} title={d.path}>
            <span className="lib-name">{d.name}<span className="lib-chip">{d.module_id}</span></span>
            <span className="lib-meta muted">{d.relative_path}</span>
          </button>
        </li>
      ))}
      {sections.map((section) => [
        <li key={`h:${section.key}`} className="viewer-ev-heading">{section.label} <span className="muted">{section.items.length}</span></li>,
        ...section.items.map((a) => {
          const flag = flagOf(a);
          return (
            <li key={a.id}>
              <button type="button" className={`lib-row${props.selected === a.id ? " selected" : ""}${flag ? " flagged" : ""}`} onClick={() => props.onSelect(a)} title={`${a.relative_path}\nsha256 ${a.hash}`}>
                <span className="lib-name">{a.label ?? a.relative_path}{a.doc_role ? <span className="lib-chip">{a.doc_role}</span> : null}{own !== null && a.origin_task_id === own ? <span className="lib-chip">this task</span> : null}{a.redaction === "redacted" ? <span className="lib-chip warn">redacted</span> : null}</span>
                <span className="lib-meta muted">{KIND_NAMES[a.kind]} · {formatBytes(a.size)} · {shortHash(a.hash)} · {a.retention_class}</span>
                {flag ? <span className="lib-flag" role="alert">{flag}</span> : null}
              </button>
            </li>
          );
        }),
      ])}
      {links.length > 0 ? <li key="h:links" className="viewer-ev-heading">Links <span className="muted">{links.length}</span></li> : null}
      {links.map((l: LibraryLink) => (
        <li key={l.id} className="lib-link">
          <span className="lib-name">{l.label}<span className="lib-chip">{scopeLabel(l)}</span></span>
          <span className="lib-meta muted" title={l.target}>{l.link_type} · {l.target}</span>
        </li>
      ))}
    </ul>
  );
}

const KIND_NAMES: Readonly<Record<Artifact["kind"], string>> = { document: "document", prototype: "prototype", evidence: "evidence", report: "report", other: "other" };

const textOf = (bytes: Uint8Array) => new TextDecoder("utf-8", { fatal: false }).decode(bytes);

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Pure preview: identity first (hash, size, provenance, retention), then the content when it verified. */
export function ArtifactPreview(props: { artifact: Artifact; verification: Verification; bytes: Uint8Array | null }) {
  const { artifact: a, verification, bytes } = props;
  const flag = flagOf({ verification });
  const mode = previewMode(a.media_type);
  let body = null;
  if (flag !== null) body = <div className="viewer-doc-notice bad" role="alert">{flag}. The library will not show or export these bytes.</div>;
  else if (bytes === null) body = <div className="viewer-doc-notice">{formatBytes(a.size)} is too large to preview here; use <code>kairos library show {a.id} --content</code>.</div>;
  else if (mode === "markdown") body = <MarkdownView source={textOf(bytes)} documentPath={a.relative_path} />;
  else if (mode === "image") body = <img className="lib-image" alt={a.label ?? a.relative_path} src={`data:${a.media_type};base64,${base64(bytes)}`} />;
  else if (mode === "text" || mode === "html") body = <pre className="lib-text">{textOf(bytes)}</pre>;
  else body = <div className="viewer-doc-notice">Binary ({a.media_type}); no preview.</div>;
  return (
    <div className="lib-preview">
      <dl className="lib-facts">
        <dt>Name</dt><dd>{a.relative_path}</dd>
        <dt>Kind</dt><dd>{a.kind}{a.doc_role ? ` (${a.doc_role})` : ""}{a.head ? "" : " · superseded"}</dd>
        <dt>Scope</dt><dd>{a.module_id === null ? "Project-wide" : `Module ${a.module_id}`}{a.origin_task_id ? ` · from task ${a.origin_task_id.slice(0, 8)}` : ""}</dd>
        <dt>SHA-256</dt><dd className="lib-hash">{a.hash}</dd>
        <dt>Size</dt><dd>{formatBytes(a.size)} · {a.media_type}</dd>
        <dt>Verified</dt><dd className={flag ? "lib-bad" : undefined}>{flag ?? "ok"}</dd>
        <dt>Retention</dt><dd>{RETENTION_HINTS[a.retention_class]}</dd>
        <dt>From</dt><dd>{provenance(a)}</dd>
      </dl>
      {mode === "html" && flag === null && bytes !== null ? <div className="viewer-doc-notice">HTML shows as source here; the canvas renders prototypes.</div> : null}
      {body}
    </div>
  );
}

/** Pure export result. */
export function ExportSummary(props: { result: ExportResult }) {
  const { bundle, validation } = props.result;
  return (
    <div className={`viewer-doc-notice${validation.ok ? " lib-ok" : " bad"}`} role="status">
      <div>{validation.ok ? "Exported; the bundle validates clean." : `Exported, but validation found ${validation.errors.length} problem${validation.errors.length === 1 ? "" : "s"}.`}</div>
      <div className="lib-hash">{bundle.path}</div>
      <div>{bundle.files} files, {formatBytes(bundle.bytes)}{bundle.excluded.length ? `; ${bundle.excluded.length} left out (secrets, bad blobs, or links)` : ""}</div>
    </div>
  );
}

export function LibraryPanel(props: { taskId: string; visible: boolean }) {
  const bridge = useBridge();
  const intents = useWorkbenchIntents();
  const [view, setView] = useState<"task" | "project">("task");
  const [projectId, setProjectId] = useState<string | null>(null);
  const [state, setState] = useState<ListState>({ phase: "loading" });
  const [selected, setSelected] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [exported, setExported] = useState<ExportState>({ phase: "idle" });
  const generation = useRef(0);
  const target: LibraryTarget = view === "project" && projectId !== null ? { projectId } : { taskId: props.taskId };

  const load = useCallback(() => {
    const gen = ++generation.current;
    const at: LibraryTarget = view === "project" && projectId !== null ? { projectId } : { taskId: props.taskId };
    void listLibrary(bridge, at, { verify: true }).then(
      (listing) => {
        if (gen !== generation.current) return;
        setState({ phase: "ready", listing });
        setProjectId(listing.project.project_id);
      },
      (error: unknown) => gen === generation.current && setState({ phase: "error", message: message(error) }),
    );
  }, [bridge, props.taskId, view, projectId]);

  useEffect(() => {
    if (props.visible) load();
    return () => { generation.current += 1; };
  }, [props.visible, load]);

  const select = (artifact: Artifact) => {
    setSelected(artifact.id);
    setPreview({ phase: "loading" });
    void readArtifact(bridge, artifact.id).then(
      (read) => setPreview({ phase: "ready", ...read }),
      (error: unknown) => setPreview({ phase: "error", message: message(error) }),
    );
  };

  const runExport = () => {
    setExported({ phase: "running" });
    void exportLibrary(bridge, target).then(
      (result) => setExported({ phase: "done", result }),
      (error: unknown) => setExported({ phase: "error", message: message(error) }),
    );
  };

  const switchView = (next: "task" | "project") => {
    if (next === view) return;
    setView(next);
    setState({ phase: "loading" });
    setExported({ phase: "idle" });
  };
  const openDesign = (doc: DesignDoc) => {
    if (projectId !== null) intents.openDocument({ kind: doc.location, project_id: projectId }, doc.relative_path, doc.name);
  };
  const title = state.phase !== "ready" ? "Library" : state.listing.task !== null ? `Library · ${state.listing.task.key}` : `Library · ${state.listing.project.name}`;

  return (
    <div className="viewer-doc-panel">
      <div className="viewer-doc-toolbar">
        <span className="viewer-doc-path">{title}</span>
        <span className="lib-views" role="group" aria-label="Library view">
          <button type="button" aria-pressed={view === "task"} onClick={() => switchView("task")} title="What this task draws on: its module's design doc and resources, the project-wide ones, and what it committed">Task</button>
          <button type="button" aria-pressed={view === "project"} disabled={projectId === null} onClick={() => switchView("project")} title="Everything in the project's library">Project</button>
        </span>
        <span className="spacer" />
        <button type="button" onClick={runExport} disabled={exported.phase === "running"}>{exported.phase === "running" ? "Exporting…" : "Export"}</button>
        <button type="button" onClick={load}>Refresh</button>
      </div>
      {exported.phase === "done" ? <ExportSummary result={exported.result} /> : null}
      {exported.phase === "error" ? <div className="viewer-doc-notice bad">Export failed: {exported.message}</div> : null}
      <div className="lib-split">
        <div className="viewer-doc-scroll lib-left">
          {state.phase === "loading" ? <div className="pane-empty">Loading library…</div> : null}
          {state.phase === "error" ? <div className="pane-empty"><div><p>Could not read the library</p><p className="muted">{state.message}</p><button type="button" onClick={load}>Retry</button></div></div> : null}
          {state.phase === "ready" ? <LibraryList listing={state.listing} selected={selected} onSelect={select} onOpenDesign={openDesign} /> : null}
        </div>
        <div className="viewer-doc-scroll lib-right">
          {preview === null ? <div className="pane-empty">Pick an artifact to see its hash, provenance, and content.</div> : null}
          {preview?.phase === "loading" ? <div className="pane-empty">Reading…</div> : null}
          {preview?.phase === "error" ? <div className="viewer-doc-notice bad">{preview.message}</div> : null}
          {preview?.phase === "ready" ? <ArtifactPreview artifact={preview.artifact} verification={preview.verification} bytes={preview.bytes} /> : null}
        </div>
      </div>
    </div>
  );
}
