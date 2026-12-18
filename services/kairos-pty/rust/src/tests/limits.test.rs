use super::*;

#[test]
fn exit_records_shrink_so_the_table_never_passes_its_row_budget() {
    assert_eq!(retained_exits(0), 256);
    assert_eq!(retained_exits(256), 256, "unchanged up to 256 live sessions");
    assert_eq!(retained_exits(257), 255);
    assert_eq!(retained_exits(MAX_SESSIONS), 112);
    for live in 0..=MAX_SESSIONS {
        assert!(live + retained_exits(live) <= MAX_ROWS);
    }
    assert_eq!(retained_exits(MAX_ROWS + 1), 0);
}

/// KAI-178: the widest rows `Host::summary` can write, at every live count the host allows.
#[test]
fn a_full_session_list_fits_one_control_frame() {
    let row = |state: &str, exit: Value| {
        json!({
            "session_id": "0".repeat(36), "runtime_epoch": 999_999, "cols": COLS_MAX, "rows": ROWS_MAX,
            "state": state, "pid": 9_999_999, "started_at": "2026-12-18T19:45:16.800Z", "lease_gen": 999_999,
            "last_input_seq": 99_999_999_999_u64, "head_seq": 99_999_999_999_u64, "oldest_seq": 99_999_999_999_u64,
            "model_applied_seq": 99_999_999_999_u64, "fidelity": "declared", "reads_paused": false, "exit": exit,
        })
        .to_string()
        .len()
            + 1
    };
    let live = row("terminating", Value::Null);
    let ended = row(
        "exited",
        json!({
            "reason": "host_drain", "exit_code": null, "signal": "SIGVTALRM", "output_complete": false,
            "tree_clean": false, "survivors": [9_999_999, 9_999_999, 9_999_999], "final_seq": 99_999_999_999_u64,
        }),
    );
    const ENVELOPE: usize = 512;
    for n in 0..=MAX_SESSIONS {
        let bytes = ENVELOPE + n * live + retained_exits(n) * ended;
        assert!(bytes <= MAX_CONTROL_BODY, "{n} live sessions list in {bytes} bytes");
    }
    assert!(ENVELOPE + MAX_SESSIONS * live + MAX_RETAINED_EXITS * ended > MAX_CONTROL_BODY, "without the row budget the list would not fit");
}

#[test]
fn the_welcome_states_the_cap_in_force() {
    assert_eq!(limits(MAX_SESSIONS)["max_sessions"], 400);
    assert_eq!(limits(70)["max_sessions"], 70);
}
