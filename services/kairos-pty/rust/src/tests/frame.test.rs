use super::*;

#[test]
fn binary_round_trip() {
    let id = "0123abcd-0000-4000-8000-00000000beef";
    let frame = encode_binary(BIN_OUTPUT, 0, id, 7, 42, b"hi");
    let mut decoder = FrameDecoder::default();
    let frames = decoder.push(&frame).unwrap();
    assert_eq!(frames.len(), 1);
    let parsed = parse_binary(&frames[0].body).unwrap();
    assert_eq!(parsed.session_id, id);
    assert_eq!(parsed.runtime_epoch, 7);
    assert_eq!(parsed.position, 42);
    assert_eq!(parsed.payload, b"hi");
}

#[test]
fn bad_header_is_fatal() {
    let mut decoder = FrameDecoder::default();
    assert!(decoder.push(&[0, 0, 0, 0, 1, 1, 0, 0]).is_err());
    let mut decoder = FrameDecoder::default();
    assert!(decoder.push(&[0, 0, 0, 0, 9, 0, 0, 0]).is_err());
    let mut decoder = FrameDecoder::default();
    assert!(decoder.push(&[0, 0x10, 0, 0, 1, 0, 0, 0]).is_err());
}

#[test]
fn lone_surrogates_parse_as_nul() {
    let map = parse_control_body(br#"{"a":"x\ud800y","b":"\ud83d\ude00","c":"\\ud800","d":"\udc80"}"#).unwrap();
    assert_eq!(map["a"], "x\u{0}y");
    assert_eq!(map["b"], "\u{1F600}");
    assert_eq!(map["c"], "\\ud800");
    assert_eq!(map["d"], "\u{0}");
}

#[test]
fn split_frames_reassemble() {
    let frame = encode_control(&serde_json::json!({"a": 1}));
    let mut decoder = FrameDecoder::default();
    assert!(decoder.push(&frame[..5]).unwrap().is_empty());
    assert_eq!(decoder.push(&frame[5..]).unwrap().len(), 1);
}
