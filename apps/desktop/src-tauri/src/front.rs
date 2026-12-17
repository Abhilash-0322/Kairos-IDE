//! Brings the workbench window forward (KAI-174): the compact queue's
//! `focus_workbench`, a banner click, and a second launch all use it.

use tauri::{AppHandle, Manager, Runtime};

use crate::security::WORKBENCH;

/// Unminimizes, shows, and focuses the workbench window; false when it is not open.
pub fn bring_workbench_forward<R: Runtime>(app: &AppHandle<R>) -> bool {
    // `get_webview_window` finds nothing while a canvas preview child webview
    // shares the window (Tauri 2.12.7), so look the window itself up.
    // `get_window` needs tauri/unstable, which `preview` turns on; without
    // `preview` the workbench never has a child webview.
    #[cfg(feature = "preview")]
    let window = app.get_window(WORKBENCH);
    #[cfg(not(feature = "preview"))]
    let window = app.get_webview_window(WORKBENCH);
    let Some(window) = window else { return false };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    true
}

#[cfg(all(test, feature = "preview"))]
mod tests {
    use super::*;
    use tauri::{LogicalPosition, LogicalSize, WebviewBuilder, WebviewUrl, WebviewWindowBuilder};

    #[test]
    fn the_workbench_comes_forward_while_a_preview_is_open() {
        let app = tauri::test::mock_app();
        assert!(!bring_workbench_forward(app.handle()), "no workbench window yet");
        let workbench = WebviewWindowBuilder::new(&app, WORKBENCH, WebviewUrl::default()).build().unwrap();
        assert!(bring_workbench_forward(app.handle()));
        let child = WebviewBuilder::new("preview", WebviewUrl::default());
        workbench
            .as_ref()
            .window()
            .add_child(child, LogicalPosition::new(0.0, 0.0), LogicalSize::new(10.0, 10.0))
            .unwrap();
        assert!(app.get_webview_window(WORKBENCH).is_none(), "Tauri now finds it: get_window is no longer needed");
        assert!(bring_workbench_forward(app.handle()));
    }
}
