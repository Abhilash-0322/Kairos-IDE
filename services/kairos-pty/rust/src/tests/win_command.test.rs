use super::*;

fn env(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
}

#[test]
fn a_folder_or_a_drive_skips_the_path_search() {
    assert!(has_folder(r"C:\bin\x.exe") && has_folder("bin/x") && has_folder("C:x"));
    assert!(!has_folder("claude") && !has_folder("codex.cmd"));
}

#[test]
fn names_follow_pathext_and_never_the_bare_script() {
    assert_eq!(file_names("claude", None), ["claude.com", "claude.exe", "claude.bat", "claude.cmd"]);
    assert_eq!(file_names("claude", Some(".EXE;.CMD;.JS;.PS1")), ["claude.exe", "claude.cmd"]);
    assert_eq!(file_names("Codex.CMD", Some(".EXE")), ["Codex.CMD", "Codex.CMD.exe"]);
    assert_eq!(file_names(r"C:\a.b\tool", Some(".EXE")), [r"C:\a.b\tool.exe"]);
}

#[test]
fn path_folders_drop_quotes_and_blanks() {
    assert_eq!(path_folders(r#"C:\a;;"C:\b c"; D:\d "#), [r"C:\a", r"C:\b c", r"D:\d"]);
}

#[test]
fn environment_names_ignore_case_and_gaps_are_filled() {
    let given = env(&[("Path", r"C:\x"), ("SYSTEMROOT", r"D:\Win")]);
    assert_eq!(env_get(&given, "PATH"), Some(r"C:\x"));
    let full = with_required_env(&given, |name| (name != "windir").then(|| format!("host-{name}")));
    assert_eq!(full[..2], given[..]);
    assert_eq!(full[2..], env(&[("SystemDrive", "host-SystemDrive"), ("ComSpec", "host-ComSpec")]));
}

const NPM: &str = "@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n\r\nIF EXIST \"%dp0%\\node.exe\" (\r\n  SET \"_prog=%dp0%\\node.exe\"\r\n) ELSE (\r\n  SET \"_prog=node\"\r\n  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n)\r\n\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & \"%_prog%\"  \"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js\" %*\r\n";

#[test]
fn npm_launchers_name_their_program() {
    assert_eq!(npm_shim(NPM), Some(Shim::Node(r"node_modules\@openai\codex\bin\codex.js".into())));
    let native = "@ECHO off\r\n\"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe\"   %*\r\n";
    assert_eq!(npm_shim(native), Some(Shim::Program(r"node_modules\@anthropic-ai\claude-code\bin\claude.exe".into())));
    assert_eq!(npm_shim("@echo off\r\necho hi %*\r\n"), None);
    assert_eq!(npm_shim("@echo off\r\n\"%dp0%\\%X%\\a.exe\" %*\r\n"), None);
    assert_eq!(npm_shim("\"%_prog%\" \"%dp0%\\a.py\" %*"), None, "a launcher for another interpreter");
}

#[test]
fn only_plain_arguments_reach_a_batch_file() {
    assert!(safe_for_batch("--model") && safe_for_batch("two words") && safe_for_batch(r"C:\a b\"));
    for bad in ["say \"hi\"", "%PATH%", "a&calc", "a|b", "line\nline", "x^y", "(a)"] {
        assert!(!safe_for_batch(bad), "{bad}");
    }
}

#[test]
fn the_cursor_question_is_taken_out_once() {
    let mut q = CursorQuery::default();
    assert_eq!(q.feed(b"\x1b[?9001h\x1b["), (b"\x1b[?9001h".to_vec(), false));
    assert_eq!(q.feed(b"6nhello"), (b"hello".to_vec(), true));
    assert_eq!(q.feed(b"\x1b[6n"), (b"\x1b[6n".to_vec(), false), "a later one is the command's own");
}

#[test]
fn output_without_the_question_passes_unchanged() {
    let mut q = CursorQuery::default();
    assert_eq!(q.feed(b"abc\x1b"), (b"abc".to_vec(), false));
    assert_eq!(q.finish(), b"\x1b");
    let mut q = CursorQuery::default();
    let long = vec![b'x'; QUERY_WINDOW];
    assert_eq!(q.feed(&long), (long.clone(), false));
    assert_eq!(q.feed(b"\x1b[6"), (b"\x1b[6".to_vec(), false), "past the window nothing is held back");
}

#[test]
fn the_answer_avoids_drawing_over_history() {
    assert_eq!(cursor_answer(40, false), b"\x1b[1;1R");
    assert_eq!(cursor_answer(40, true), b"\x1b[40;1R");
}

#[test]
fn forced_and_interrupted_exits_read_as_signals() {
    assert_eq!(decode_exit(0), (Some(0), None));
    assert_eq!(decode_exit(259), (Some(259), None));
    assert_eq!(decode_exit(0xC000_013A), (None, Some(2)));
    assert_eq!(decode_exit(KILLED_EXIT), (None, Some(9)));
    assert_eq!(decode_exit(0xC000_0005), (Some(-1_073_741_819), None));
}
