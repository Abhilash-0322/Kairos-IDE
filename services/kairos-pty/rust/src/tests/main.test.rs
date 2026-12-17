use super::version_line;

#[test]
fn prints_the_crate_version() {
    assert_eq!(version_line(), "kairos-pty 0.0.0");
}
