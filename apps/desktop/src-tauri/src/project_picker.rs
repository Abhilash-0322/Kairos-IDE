// Linux dialogs run in the desktop process so they inherit the graphical session.
// Other platforms continue to use the coordinator's existing picker.
use serde::Deserialize;
use tauri::Webview;

use crate::security::IpcError;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Folder,
    Documents,
}

/// Only the workbench can open a picker. No shell commands or paths come from the webview.
#[tauri::command]
pub async fn choose_project_path(webview: Webview, kind: Kind, prompt: String) -> Result<Option<Vec<String>>, IpcError> {
    crate::lifecycle::check_caller(&webview)?;
    if prompt.len() > 200 || prompt.contains('\0') {
        return Err(IpcError { code: "E_INVALID_ARGUMENT", message: "Invalid picker title".into() });
    }
    #[cfg(target_os = "linux")]
    {
        tauri::async_runtime::spawn_blocking(move || linux_pick(kind, &prompt))
            .await
            .map_err(|error| IpcError { code: "E_PICKER_FAILED", message: error.to_string() })?
            .map(Some)
            .map_err(|message| IpcError { code: "E_PICKER_FAILED", message })
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = kind;
        Ok(None)
    }
}

#[cfg(target_os = "linux")]
fn linux_pick(kind: Kind, prompt: &str) -> Result<Vec<String>, String> {
    let zenity = vec!["--file-selection".to_string(), format!("--title={prompt}")];
    let mut zenity = zenity;
    match kind {
        Kind::Folder => zenity.push("--directory".into()),
        Kind::Documents => zenity.extend(["--multiple", "--separator=\n", "--file-filter=Documents | *.md *.markdown *.txt *.pdf"].map(str::to_owned)),
    }
    let mut kdialog = vec!["--title".to_string(), prompt.to_string()];
    match kind {
        Kind::Folder => kdialog.push("--getexistingdirectory".into()),
        Kind::Documents => kdialog.extend(["--getopenfilename", ".", "*.md *.markdown *.txt *.pdf", "--multiple", "--separate-output"].map(str::to_owned)),
    }
    pick_with(&[("zenity", zenity), ("kdialog", kdialog)], kind)
}

#[cfg(target_os = "linux")]
fn pick_with(commands: &[(&str, Vec<String>)], kind: Kind) -> Result<Vec<String>, String> {
    use std::io::ErrorKind;
    use std::process::Command;
    for (program, args) in commands {
        let output = match Command::new(program).args(args).output() {
            Ok(output) => output,
            Err(error) if error.kind() == ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Could not open {program}: {error}")),
        };
        if !output.status.success() {
            let detail = String::from_utf8_lossy(&output.stderr);
            let lower = detail.to_lowercase();
            let display_error =
                ["cannot open display", "failed to open", "unable to init", "could not connect", "cannot connect"].iter().any(|text| lower.contains(text));
            if output.status.code() == Some(1) && !display_error {
                return Ok(Vec::new());
            }
            return Err(format!("{program} failed: {}", detail.trim()));
        }
        let output = String::from_utf8(output.stdout).map_err(|error| format!("Invalid picker output: {error}"))?;
        let mut paths: Vec<String> = output.lines().filter(|path| path.starts_with('/')).map(str::to_owned).collect();
        if matches!(kind, Kind::Folder) {
            paths.truncate(1);
            for path in &mut paths {
                while path.len() > 1 && path.ends_with('/') {
                    path.pop();
                }
            }
        }
        return Ok(paths);
    }
    Err("Install zenity or kdialog to choose a path, or type the path instead.".into())
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::{Kind, pick_with};

    #[test]
    fn reads_selections_and_cancel() {
        let command = |script: &str| vec![("sh", vec!["-c".into(), script.into()])];
        assert_eq!(pick_with(&command("printf '/tmp/My project/\\n'"), Kind::Folder), Ok(vec!["/tmp/My project".into()]));
        assert_eq!(pick_with(&command("printf '/tmp/a.md\\n/tmp/b.txt\\n'"), Kind::Documents), Ok(vec!["/tmp/a.md".into(), "/tmp/b.txt".into()]));
        assert_eq!(pick_with(&command("exit 1"), Kind::Folder), Ok(vec![]));
        assert!(pick_with(&command("echo 'cannot open display' >&2; exit 1"), Kind::Folder).is_err());
    }

    #[test]
    fn missing_tool_falls_back() {
        let commands = [("kairos-nonexistent-picker", vec![]), ("sh", vec!["-c".into(), "printf '/tmp/folder\\n'".into()])];
        assert_eq!(pick_with(&commands, Kind::Folder), Ok(vec!["/tmp/folder".into()]));
    }
}
