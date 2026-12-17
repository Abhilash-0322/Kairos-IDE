// Drill-only updater run for M13-C6 (KAI-081), the Tauri successor of
// `apps/desktop/src/main/update-drill.ts`. Everything that runs is behind the
// off-by-default `update-drill` cargo feature: a release build has no updater
// plugin, no drill entry point, and no insecure-transport setting (M13 section
// 3, "The update feed"). The tests below run in every build and prove that.
//
// A drill build gets its feed setting and the drill public key from
// `tauri build --config` (apps/desktop/scripts/package-mac.mjs --drill); the
// private key stays in the macOS Keychain. Launched with
// KAIROS_UPDATE_DRILL_REPORT set, the app opens no window: it checks the feed at
// KAIROS_UPDATE_URL, downloads and verifies the signed `.app.tar.gz`, lets
// tauri-plugin-updater replace its own bundle, writes one JSON report, and exits.

/// File the drill writes its report to. Unset means a normal launch.
#[cfg_attr(not(feature = "update-drill"), allow(dead_code))]
pub const REPORT_ENV: &str = "KAIROS_UPDATE_DRILL_REPORT";
/// The feed (`latest.json`) URL.
#[cfg_attr(not(feature = "update-drill"), allow(dead_code))]
pub const URL_ENV: &str = "KAIROS_UPDATE_URL";

#[cfg(feature = "update-drill")]
pub use drill::{plugin, start};

#[cfg(feature = "update-drill")]
mod drill {
    use std::path::PathBuf;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    use serde::Serialize;
    use tauri::plugin::TauriPlugin;
    use tauri::{AppHandle, Runtime, Url};
    use tauri_plugin_updater::UpdaterExt;

    use super::{REPORT_ENV, URL_ENV};

    #[derive(Debug, Default, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Report {
        /// `installed`, `no-update`, `config-error`, `check-error`, or `install-error`.
        pub outcome: String,
        pub feed_url: Option<String>,
        pub current_version: String,
        pub offered_version: Option<String>,
        pub download_url: Option<String>,
        pub downloaded_bytes: u64,
        pub error: Option<String>,
        pub executable: Option<PathBuf>,
        pub started_at_ms: u128,
        pub finished_at_ms: u128,
    }

    fn now_ms() -> u128 {
        SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or_default()
    }

    pub fn plugin<R: Runtime>() -> TauriPlugin<R, tauri_plugin_updater::Config> {
        tauri_plugin_updater::Builder::new().build()
    }

    /// Runs the drill when KAIROS_UPDATE_DRILL_REPORT is set and returns true;
    /// the caller then opens no window. Returns false for a normal launch.
    pub fn start<R: Runtime>(app: &AppHandle<R>) -> bool {
        let Some(path) = std::env::var_os(REPORT_ENV).filter(|value| !value.is_empty()).map(PathBuf::from) else {
            return false;
        };
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let report = run(&app).await;
            let text = serde_json::to_string_pretty(&report).unwrap_or_default();
            if let Err(error) = std::fs::write(&path, format!("{text}\n")) {
                eprintln!("kairos: update drill could not write {}: {error}", path.display());
            }
            app.exit(0);
        });
        true
    }

    async fn run<R: Runtime>(app: &AppHandle<R>) -> Report {
        let mut report = Report {
            current_version: app.package_info().version.to_string(),
            executable: std::env::current_exe().ok(),
            started_at_ms: now_ms(),
            ..Report::default()
        };
        let fail = |mut report: Report, outcome: &str, error: String| {
            report.outcome = outcome.into();
            report.error = Some(error);
            report.finished_at_ms = now_ms();
            report
        };
        let url = match std::env::var(URL_ENV).map_err(|e| e.to_string()).and_then(|u| Url::parse(&u).map_err(|e| e.to_string())) {
            Ok(url) => url,
            Err(error) => return fail(report, "config-error", format!("{URL_ENV}: {error}")),
        };
        report.feed_url = Some(url.to_string());
        let updater = match app.updater_builder().endpoints(vec![url]).map(|b| b.timeout(Duration::from_secs(120))).and_then(|b| b.build()) {
            Ok(updater) => updater,
            Err(error) => return fail(report, "config-error", error.to_string()),
        };
        let update = match updater.check().await {
            Ok(Some(update)) => update,
            Ok(None) => {
                report.outcome = "no-update".into();
                report.finished_at_ms = now_ms();
                return report;
            }
            Err(error) => return fail(report, "check-error", error.to_string()),
        };
        report.offered_version = Some(update.version.clone());
        report.download_url = Some(update.download_url.to_string());
        let mut bytes = 0u64;
        // download_and_install verifies the minisign signature against the
        // public key built into this app before it touches the bundle (F3).
        let installed = update.download_and_install(|chunk, _total| bytes += chunk as u64, || {}).await;
        report.downloaded_bytes = bytes;
        match installed {
            Ok(()) => report.outcome = "installed".into(),
            Err(error) => return fail(report, "install-error", error.to_string()),
        }
        report.finished_at_ms = now_ms();
        report
    }
}

#[cfg(test)]
mod tests {
    /// What tauri-build resolved for this build, as in `lifecycle::tests`.
    const ACL: &str = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
    const CONFIG: &str = include_str!("../tauri.conf.json");

    /// A release build carries no updater plugin and no updater permission.
    #[cfg(not(feature = "update-drill"))]
    #[test]
    fn a_default_build_has_no_updater_plugin() {
        assert!(ACL.contains("allow-daemon-status"), "the ACL file is the resolved app manifest");
        assert!(!ACL.contains("updater"), "an updater permission is in the app manifest");
    }

    #[cfg(feature = "update-drill")]
    #[test]
    fn a_drill_build_has_the_updater_plugin_but_no_webview_grants_it() {
        assert!(ACL.contains("updater"));
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/workbench.json")).unwrap();
        assert!(!capability.to_string().contains("updater"), "M13 9.1: the updater runs from Rust only");
    }

    /// The committed config never trusts plain HTTP, invalid certificates, or a
    /// drill key: drill builds pass those through `tauri build --config` only.
    #[test]
    fn the_committed_config_has_no_insecure_transport_or_drill_key() {
        let config: serde_json::Value = serde_json::from_str(CONFIG).unwrap();
        let text = config.to_string();
        for setting in ["dangerousInsecureTransportProtocol", "dangerousAcceptInvalidCerts", "dangerousAcceptInvalidHostnames", "pubkey"] {
            assert!(!text.contains(setting), "tauri.conf.json sets {setting}");
        }
        assert!(config["plugins"].get("updater").is_none(), "the update feed is chosen at Phase 5: 5.4");
    }
}
