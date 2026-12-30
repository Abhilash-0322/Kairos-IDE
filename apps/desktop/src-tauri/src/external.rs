// `open_external`: web pages (terminal and evidence links, the Remote access
// panel's fix buttons), the Tailscale app, and a node's screen open outside
// Kairos. The webview has no shell or opener plugin (M13 section 9.1), so this
// command is the only way out, and `parse_target` is its gate. No new crate:
// the URL is checked with the `url` parser Tauri already re-exports.
use std::path::Path;

use tauri::{Manager, Url, Webview};

use crate::Shell;
use crate::security::IpcError;

/// Error code for a target outside the allowlist.
pub const E_IPC_DENIED: &str = "E_IPC_DENIED";
/// Error code for an allowlisted target that `open` failed to open.
pub const E_OPEN_FAILED: &str = "E_OPEN_FAILED";

/// The Mac app's bundle IDs: Standalone (`macsys`) and App Store (`macos`).
const BUNDLES: &[&str] = &["io.tailscale.ipn.macsys", "io.tailscale.ipn.macos"];

/// KAI-191: the only screen address: `node.screen.open`'s tunnel on this Mac's loopback.
const SCREEN_PREFIX: &str = "vnc://127.0.0.1:";

/// The third-party license file in the bundle's resources (KAI-252); the packaging scripts
/// (`scripts/third-party-licenses.mjs`) put it there.
const LICENSES_FILE: &str = "THIRD-PARTY-LICENSES.txt";

/// What the system opener is asked to open.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Target {
    Url(String),
    Bundle(&'static str),
    /// The bundled license file's absolute path, from `licenses_target` only.
    Licenses(String),
}

impl Target {
    /// The opener's arguments. A URL target always starts with `http://`, `https://` or
    /// `vnc://`, so it can never be read as an option.
    pub fn args(&self) -> Vec<&str> {
        match self {
            Self::Url(target) | Self::Licenses(target) => vec![target.as_str()],
            Self::Bundle(id) => vec!["-b", id],
        }
    }
}

fn denied(message: impl Into<String>) -> IpcError {
    IpcError { code: E_IPC_DENIED, message: message.into() }
}

/// True for exactly `vnc://127.0.0.1:<1024 to 65535>`: no user, path, query, or
/// other host. Digits only, with no sign or leading zero, so nothing else fits.
fn is_screen(target: &str) -> bool {
    target
        .strip_prefix(SCREEN_PREFIX)
        .is_some_and(|port| port.bytes().all(|b| b.is_ascii_digit()) && !port.starts_with('0') && port.parse::<u16>().is_ok_and(|p| p >= 1024))
}

/// Accepts the Tailscale app, a KAI-191 screen, and any http or https page. A page comes from
/// agent output or a task's documents, so it is untrusted: no other scheme, no user name that can
/// pose as the host, and what opens is the parser's own form, with quotes and spaces encoded.
pub fn parse_target(target: &str) -> Result<Target, IpcError> {
    if let Some(id) = BUNDLES.iter().find(|id| **id == target) {
        return Ok(Target::Bundle(id));
    }
    if is_screen(target) {
        return Ok(Target::Url(target.to_string()));
    }
    match Url::parse(target) {
        Ok(url) if matches!(url.scheme(), "http" | "https") && url.username().is_empty() && url.password().is_none() => Ok(Target::Url(url.into())),
        _ => Err(denied(format!("{target:?} is not an allowed target"))),
    }
}

/// The bundled license file. The webview names no path, so this can open nothing else.
fn licenses_target(resources: &Path) -> Result<Target, IpcError> {
    let missing = |message: &str| IpcError { code: E_OPEN_FAILED, message: message.to_string() };
    let file = resources.join(LICENSES_FILE);
    if !file.is_absolute() || !file.is_file() {
        return Err(missing("this build has no third-party license file; packaged builds include it"));
    }
    file.to_str().map(|path| Target::Licenses(path.to_string())).ok_or_else(|| missing("the app's folder has a name Kairos cannot read"))
}

/// The system's own opener, with no shell in between; the same programs as kairosd's open-external.ts.
fn opener() -> std::process::Command {
    #[cfg(target_os = "macos")]
    return std::process::Command::new("/usr/bin/open");
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let mut command = std::process::Command::new(std::path::Path::new(&root).join("System32").join("rundll32.exe"));
        command.arg("url.dll,FileProtocolHandler");
        command
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    return std::process::Command::new("xdg-open");
}

/// Runs the opener and waits for it; it returns once the system has the
/// request, so this does not wait on the opened app.
pub fn open(target: &Target) -> Result<(), IpcError> {
    let failed = |message: String| IpcError { code: E_OPEN_FAILED, message };
    if cfg!(not(target_os = "macos")) && matches!(target, Target::Bundle(_)) {
        return Err(failed("the Tailscale app opens from here only on a Mac".to_string()));
    }
    let output =
        opener().args(target.args()).stdin(std::process::Stdio::null()).output().map_err(|e| failed(format!("the system opener did not start: {e}")))?;
    if output.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr);
        Err(failed(format!("the system opener failed ({}): {}", output.status, stderr.trim())))
    }
}

#[tauri::command]
pub async fn open_external(webview: Webview, shell: tauri::State<'_, Shell>, target: String) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let target = parse_target(&target)?;
    tauri::async_runtime::spawn_blocking(move || open(&target))
        .await
        .map_err(|e| IpcError { code: E_OPEN_FAILED, message: format!("open task failed: {e}") })?
}

/// KAI-252: opens the third-party license file from Settings › General › About Kairos.
#[tauri::command]
pub async fn open_licenses(webview: Webview, shell: tauri::State<'_, Shell>) -> Result<(), IpcError> {
    shell.check(&webview)?;
    let resources = webview.path().resource_dir().map_err(|e| IpcError { code: E_OPEN_FAILED, message: format!("the app's resources were not found: {e}") })?;
    let target = licenses_target(&resources)?;
    tauri::async_runtime::spawn_blocking(move || open(&target))
        .await
        .map_err(|e| IpcError { code: E_OPEN_FAILED, message: format!("open task failed: {e}") })?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_license_target_is_only_the_bundled_file_and_a_missing_one_says_so() {
        let dir = std::env::temp_dir().join(format!("kairos-licenses-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(licenses_target(&dir).unwrap_err().code, E_OPEN_FAILED);
        assert_eq!(licenses_target(Path::new("relative")).unwrap_err().code, E_OPEN_FAILED);
        let file = dir.join(LICENSES_FILE);
        std::fs::write(&file, "x").unwrap();
        let target = licenses_target(&dir).unwrap();
        assert_eq!(target.args(), vec![file.to_str().unwrap()]);
        std::fs::remove_dir_all(&dir).unwrap();
        // The webview's own command never reaches a file.
        assert_eq!(parse_target(file.to_str().unwrap()).unwrap_err().code, E_IPC_DENIED);
    }

    #[test]
    fn accepts_web_pages_and_the_tailscale_app() {
        for page in [
            "https://tailscale.com/download/mac",
            "https://login.tailscale.com/admin/dns",
            "https://github.com/a/b/pull/7?x=1&y=2#top",
            "http://localhost:5173/",
        ] {
            assert_eq!(parse_target(page).unwrap(), Target::Url(page.into()), "{page}");
        }
        // Encoded by the parser, so nothing in it can end or split an argument.
        assert_eq!(parse_target("https://a.example/x\" y").unwrap(), Target::Url("https://a.example/x%22%20y".into()));
        assert_eq!(parse_target("io.tailscale.ipn.macsys").unwrap(), Target::Bundle("io.tailscale.ipn.macsys"));
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap(), Target::Bundle("io.tailscale.ipn.macos"));
    }

    #[test]
    fn accepts_a_screen_tunnel_on_this_macs_loopback() {
        for target in ["vnc://127.0.0.1:1024", "vnc://127.0.0.1:5901", "vnc://127.0.0.1:52291", "vnc://127.0.0.1:65535"] {
            let parsed = parse_target(target).unwrap();
            assert_eq!(parsed, Target::Url(target.into()), "{target}");
            assert_eq!(parsed.args(), vec![target]);
        }
    }

    #[test]
    fn refuses_everything_else() {
        let refused = [
            "",
            "github.com",
            "https://",
            "https://user@login.tailscale.com/admin/dns",
            "https://github.com@evil.example/",
            "https://user:secret@evil.example/",
            "file:///C:/Windows/System32/calc.exe",
            "ms-settings:display",
            "data:text/html,x",
            "file:///Applications/Tailscale.app",
            "/Applications/Tailscale.app",
            "-a Terminal",
            "io.tailscale.ipn.macsys ",
            "io.tailscale.ipn",
            "com.apple.Terminal",
            "javascript:alert(1)",
            "vnc://127.0.0.1",
            "vnc://127.0.0.1:",
            "vnc://127.0.0.1:0",
            "vnc://127.0.0.1:1023",
            "vnc://127.0.0.1:65536",
            "vnc://127.0.0.1:118085",
            "vnc://127.0.0.1:05901",
            "vnc://127.0.0.1:+5901",
            "vnc://127.0.0.1:5901/",
            "vnc://127.0.0.1:5901/path",
            "vnc://127.0.0.1:5901?quality=low",
            "vnc://127.0.0.1:5901#x",
            "vnc://127.0.0.1:5901 ",
            " vnc://127.0.0.1:5901",
            "vnc://127.0.0.1:5901\n",
            "vnc://user@127.0.0.1:5901",
            "vnc://user:secret@127.0.0.1:5901",
            "vnc://127.0.0.1:5901@evil.example",
            "vnc://127.0.0.1:5901@evil.example:5901",
            "vnc://localhost:5901",
            "vnc://192.0.2.2:5901",
            "vnc://[::1]:5901",
            "vnc://127.1:5901",
            "vnc://0.0.0.0:5901",
            "VNC://127.0.0.1:5901",
            "ssh://127.0.0.1:5901",
        ];
        for target in refused {
            let err = parse_target(target).unwrap_err();
            assert_eq!(err.code, E_IPC_DENIED, "{target:?}");
        }
    }

    #[test]
    fn open_arguments_never_start_with_a_dash_except_the_bundle_flag() {
        assert_eq!(parse_target("https://login.tailscale.com/admin/dns").unwrap().args(), vec!["https://login.tailscale.com/admin/dns"]);
        assert_eq!(parse_target("io.tailscale.ipn.macos").unwrap().args(), vec!["-b", "io.tailscale.ipn.macos"]);
    }
}
