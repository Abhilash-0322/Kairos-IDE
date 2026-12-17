use super::*;
use serde_json::json;

#[test]
fn loads_and_validates() {
    let s = Schemas::load().unwrap();
    assert!(s.has("requests.schema.json#/$defs/pty.spawn"));
    assert!(!s.has("requests.schema.json#/$defs/pty.teleport"));
    let ok = json!({"v": 1, "kind": "req", "id": "a", "type": "host.ping", "body": {}});
    assert_eq!(s.validate("envelope.schema.json#/$defs/Envelope", &ok), None);
    let bad = json!({"kind": "req", "id": "a", "type": "host.ping", "body": {}});
    assert!(s.validate("envelope.schema.json#/$defs/Envelope", &bad).is_some());
    let spawn = json!({"session_id": "nope", "cols": "80"});
    assert!(s.validate("requests.schema.json#/$defs/pty.spawn", &spawn).is_some());
}

#[test]
fn integers_follow_javascript() {
    assert_eq!(as_safe_integer(&json!(3)), Some(3));
    assert_eq!(as_safe_integer(&json!(3.0)), Some(3));
    assert_eq!(as_safe_integer(&json!(3.5)), None);
    assert_eq!(as_safe_integer(&json!(9_007_199_254_740_992u64)), None);
}
