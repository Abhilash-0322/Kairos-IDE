use super::*;

#[test]
fn civil_dates() {
    assert_eq!(civil_from_days(0), (1970, 1, 1));
    assert_eq!(civil_from_days(20_768), (2026, 11, 11));
}

#[test]
fn uuid_shape() {
    let id = random_uuid();
    assert!(crate::frame::is_uuid(&id));
    assert_eq!(&id[14..15], "4");
}

#[test]
fn token_compare() {
    assert!(constant_time_eq(b"abc", b"abc"));
    assert!(!constant_time_eq(b"abd", b"abc"));
    assert!(!constant_time_eq(b"ab", b"abc"));
    assert!(!constant_time_eq(b"abcd", b"abc"));
}
