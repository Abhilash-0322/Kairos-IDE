// KAI-122 lane H: the quiet note a viewer shows when the running kairosd (or this app's relay)
// predates a method it needs. The installed app talks to the current daemon until the next
// service install, so a new view must say so instead of failing or going blank.
const MISSING_CODES: readonly string[] = ["E_UNKNOWN_TYPE", "E_IPC_DENIED"];

/** True when the failure means "this kairosd or relay does not know the method yet". */
export function isMissingService(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null;
  if (typeof e?.code === "string" && MISSING_CODES.includes(e.code)) return true;
  return typeof e?.message === "string" && /E_UNKNOWN_TYPE|E_IPC_DENIED|not on the desktop allowlist/.test(e.message);
}

export function ServiceNote(props: { what: string }) {
  return (
    <div className="pane-empty viewer-service-note">
      <div>
        <p>{props.what} needs the updated Kairos service.</p>
        <p className="muted">It shows here after Kairos installs its next service update.</p>
      </div>
    </div>
  );
}
