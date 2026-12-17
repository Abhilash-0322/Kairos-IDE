// Pair a device (KAI-094 strategy section 4.2): choose access and projects,
// then show the QR code, the code in large type, the URL, and a 10:00
// countdown until the phone pairs, the code expires, or the modal closes.
// Closing cancels an offer still open (PairFlow.close).
//
// The QR code opens the native Kairos app (`kairos://pair?gateway=…#c=…`,
// KAI-094 lane D; the maintainer chose "Native app, QR opens it", 2026-11-30). The
// gateway's https link stays below as "Pair in Safari instead" for a phone
// without the app.
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { appLinkForPairUrl } from "@kairos/remote-web/client";
import { useNow } from "../hooks.js";
import { ACCESS_HELP, ACCESS_LABEL, countdown, scopeLabel } from "./format.js";
import { encodeQr, qrSvgPath } from "./qr.js";
import { copyText, type ProjectRef } from "./RemotePanel.js";
import { PairFlow, type PairState, type RemoteStore } from "./store.js";
import type { Access, ProjectScope } from "./types.js";

export const PAIR_HINT = "Scan with your iPhone's camera to open the Kairos app. Your phone must be signed in to the same Tailscale account.";
export const SAFARI_HINT = "Pair in Safari instead";

/** What the QR code encodes: the app link, or the https link when kairosd's URL cannot make one. */
export function qrPayload(pairUrl: string): string {
  return appLinkForPairUrl(pairUrl) ?? pairUrl;
}

const QR_MARGIN = 4;

export function QrSvg(props: { text: string; className?: string }) {
  const svg = useMemo(() => {
    const code = encodeQr(props.text);
    const side = code.size + 2 * QR_MARGIN;
    return { side, path: qrSvgPath(code, QR_MARGIN), version: code.version };
  }, [props.text]);
  return (
    <svg
      className={props.className ?? "remote-qr"}
      viewBox={`0 0 ${svg.side} ${svg.side}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR code for the pairing link"
      data-qr-version={svg.version}
    >
      <rect width={svg.side} height={svg.side} fill="#fff" />
      <path d={svg.path} fill="#000" />
    </svg>
  );
}

function Choose(props: { state: PairState & { phase: "choose" | "starting" }; projects: ReadonlyArray<ProjectRef>; onBegin: (access: Access, scope: ProjectScope) => void; onClose: () => void }) {
  const [access, setAccess] = useState<Access>("operate"); // the maintainer 2026-12-07 (KAI-159): a phone pairs at operate unless the user picks less
  const [allProjects, setAllProjects] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const starting = props.state.phase === "starting";
  const scope: ProjectScope = allProjects ? "all" : [...picked];
  return (
    <>
      <h2>Pair a device</h2>
      <fieldset className="remote-choice-group">
        <legend>Access</legend>
        {(["observe", "respond", "operate"] as const).map((a) => (
          <label className="remote-choice" key={a}>
            <input type="radio" name="remote-access" checked={access === a} onChange={() => setAccess(a)} disabled={starting} />
            <span>{ACCESS_LABEL[a]}<small>{ACCESS_HELP[a]}</small></span>
          </label>
        ))}
      </fieldset>
      <fieldset className="remote-choice-group">
        <legend>Projects</legend>
        <label className="remote-choice">
          <input type="radio" name="remote-scope" checked={allProjects} onChange={() => setAllProjects(true)} disabled={starting} />
          <span>All projects</span>
        </label>
        <label className="remote-choice">
          <input type="radio" name="remote-scope" checked={!allProjects} onChange={() => setAllProjects(false)} disabled={starting || props.projects.length === 0} />
          <span>Only these projects</span>
        </label>
        {!allProjects ? (
          <div className="remote-project-list">
            {props.projects.map((p) => (
              <label key={p.project_id}>
                <input
                  type="checkbox"
                  checked={picked.has(p.project_id)}
                  onChange={(e) => setPicked((s) => { const next = new Set(s); if (e.target.checked) next.add(p.project_id); else next.delete(p.project_id); return next; })}
                />
                {p.name}
              </label>
            ))}
          </div>
        ) : null}
      </fieldset>
      {props.state.phase === "choose" && props.state.error !== null ? <div className="mark-error">{props.state.error}</div> : null}
      <div className="remote-modal-footer">
        <button onClick={props.onClose}>Cancel</button>
        <button className="primary" disabled={starting || (!allProjects && picked.size === 0)} onClick={() => props.onBegin(access, scope)}>
          {starting ? "Making a code…" : "Show code"}
        </button>
      </div>
    </>
  );
}

/** The modal's body for one flow state; pure, so tests render every state from fixtures. */
export function PairBody(props: {
  state: PairState;
  remainingMs: number | null;
  projects: ReadonlyArray<ProjectRef>;
  onBegin: (access: Access, scope: ProjectScope) => void;
  onAgain: () => void;
  onClose: () => void;
}) {
  const { state } = props;
  const [copied, setCopied] = useState(false);
  switch (state.phase) {
    case "choose":
    case "starting":
      return <Choose state={state} projects={props.projects} onBegin={props.onBegin} onClose={props.onClose} />;
    case "waiting":
      return (
        <div data-pair="waiting">
          <h2>Pair a device</h2>
          <div className="remote-qr-wrap">
            <QrSvg text={qrPayload(state.offer.pair_url)} />
            <div>
              <div className="remote-code">{state.offer.code}</div>
              <div className="remote-countdown" aria-live="off">{countdown(props.remainingMs ?? 0)}</div>
              <div className="muted remote-waiting">Waiting for your device…</div>
              <div className="muted">{ACCESS_LABEL[state.access]} · {scopeLabel(state.projectScope, props.projects)}</div>
            </div>
          </div>
          <p className="muted">{PAIR_HINT}</p>
          <div className="remote-safari">{SAFARI_HINT}</div>
          <div className="remote-url-row">
            <code>{state.offer.pair_url}</code>
            <button onClick={() => void copyText(state.offer.pair_url).then(setCopied)}>{copied ? "Copied" : "Copy"}</button>
          </div>
          <div className="remote-modal-footer"><button onClick={props.onClose}>Cancel</button></div>
        </div>
      );
    case "success":
      return (
        <div data-pair="success">
          <div className="remote-result ok">
            <div className="big">Paired {state.label}</div>
            <div className="muted">{ACCESS_LABEL[state.access]} · {scopeLabel(state.projectScope, props.projects)}</div>
          </div>
          <div className="remote-modal-footer"><button className="primary" onClick={props.onClose}>Done</button></div>
        </div>
      );
    case "expired":
      return (
        <div data-pair="expired">
          <div className="remote-result expired">
            <div className="big">Code expired</div>
            <div className="muted">{state.burned ? "Too many wrong tries used up this code." : "Codes last 10 minutes and work once."}</div>
          </div>
          <div className="remote-modal-footer"><button onClick={props.onClose}>Close</button><button className="primary" onClick={props.onAgain}>New code</button></div>
        </div>
      );
    case "cancelled":
      return (
        <div data-pair="cancelled">
          <div className="remote-result expired">
            <div className="big">Code cancelled</div>
            <div className="muted">This code no longer works.</div>
          </div>
          <div className="remote-modal-footer"><button onClick={props.onClose}>Close</button><button className="primary" onClick={props.onAgain}>New code</button></div>
        </div>
      );
  }
}

export function PairModal(props: { store: RemoteStore; projects: ReadonlyArray<ProjectRef>; onClose: () => void; flow?: PairFlow }) {
  const flow = useMemo(() => props.flow ?? new PairFlow(props.store), [props.flow, props.store]);
  const state = useSyncExternalStore((notify) => flow.subscribe(notify), () => flow.current, () => flow.current);
  const now = useNow(1_000);
  useEffect(() => {
    flow.open();
    return () => void flow.close();
  }, [flow]);
  const close = () => {
    void flow.close();
    props.onClose();
  };
  return (
    <div className="remote-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="remote-modal" role="dialog" aria-modal="true" aria-label="Pair a device" onKeyDown={(e) => { if (e.key === "Escape") close(); }}>
        <PairBody
          state={state}
          remainingMs={flow.remainingMs(now)}
          projects={props.projects}
          onBegin={(access, scope) => void flow.begin(access, scope)}
          onAgain={() => flow.again()}
          onClose={close}
        />
      </div>
    </div>
  );
}
