// Probe builds only (dev-probe.ts): sends one report through the test-only
// `probe_report` command. It lives in bridge/ because only this folder may
// import @tauri-apps/api (.oxlintrc.json, M13 section 9.3); nothing outside
// the probe imports it, so production bundles never contain it.
export async function probeReport(report: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("probe_report", { report });
}
