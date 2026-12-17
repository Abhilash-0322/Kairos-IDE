// M2 section 4: frames, binary bodies, and their validation rules. All integers
// are big-endian. Terminal bytes are opaque and never decoded. This mirrors
// packages/ksp/src/pty/frame.ts byte for byte (KAI-006 R2).
use crate::limits::{MAX_BINARY_BODY, MAX_CONTROL_BODY, MAX_OUTPUT_CHUNK, MAX_SNAPSHOT_CHUNK};
use serde_json::Value;

pub const FRAME_HEADER: usize = 8;
pub const BIN_HEADER: usize = 36;
pub const FRAME_CONTROL: u8 = 0x01;
pub const FRAME_BINARY: u8 = 0x02;

pub const BIN_OUTPUT: u8 = 0x01;
pub const BIN_INPUT: u8 = 0x02;
pub const BIN_SNAPSHOT_CHUNK: u8 = 0x03;
pub const BIN_MODEL_FEED: u8 = 0x04;
pub const BIN_MODEL_REPLY: u8 = 0x05;
pub const BIN_FLAG_REPLAY: u8 = 0x01;

const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Debug)]
pub struct FrameError(pub String);

pub struct RawFrame {
    pub frame_type: u8,
    pub body: Vec<u8>,
}

pub struct BinaryFrame {
    pub bin_type: u8,
    pub flags: u8,
    pub session_id: String,
    pub runtime_epoch: u32,
    pub position: u64,
    pub lease_gen: u32,
    pub payload: Vec<u8>,
}

pub fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    bytes.iter().enumerate().all(|(i, &b)| match i {
        8 | 13 | 18 | 23 => b == b'-',
        _ => b.is_ascii_digit() || (b'a'..=b'f').contains(&b),
    })
}

fn uuid_to_bytes(uuid: &str, out: &mut [u8]) {
    let hex: Vec<u8> = uuid.bytes().filter(|&b| b != b'-').collect();
    for i in 0..16 {
        out[i] = (nibble(hex[2 * i]) << 4) | nibble(hex[2 * i + 1]);
    }
}

fn nibble(b: u8) -> u8 {
    if b.is_ascii_digit() { b - b'0' } else { b - b'a' + 10 }
}

pub fn bytes_to_uuid(src: &[u8]) -> String {
    let mut s = String::with_capacity(36);
    for (i, b) in src.iter().take(16).enumerate() {
        if i == 4 || i == 6 || i == 8 || i == 10 {
            s.push('-');
        }
        s.push_str(&format!("{b:02x}"));
    }
    s
}

pub fn encode_control(message: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(message).unwrap_or_default();
    let mut out = Vec::with_capacity(FRAME_HEADER + body.len());
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&[FRAME_CONTROL, 0, 0, 0]);
    out.extend_from_slice(&body);
    out
}

/// Encodes one binary frame. The session_id must be a canonical UUID; the host
/// only sends UUIDs it validated on the way in.
pub fn encode_binary(bin_type: u8, flags: u8, session_id: &str, epoch: u32, position: u64, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![0u8; FRAME_HEADER + BIN_HEADER];
    out[0..4].copy_from_slice(&((BIN_HEADER + payload.len()) as u32).to_be_bytes());
    out[4] = FRAME_BINARY;
    let b = FRAME_HEADER;
    out[b] = bin_type;
    out[b + 1] = flags;
    uuid_to_bytes(session_id, &mut out[b + 4..b + 20]);
    out[b + 20..b + 24].copy_from_slice(&epoch.to_be_bytes());
    out[b + 24..b + 32].copy_from_slice(&position.to_be_bytes());
    out.extend_from_slice(payload);
    out
}

pub fn parse_binary(body: &[u8]) -> Result<BinaryFrame, FrameError> {
    if body.len() < BIN_HEADER {
        return Err(FrameError(format!("binary body is {} bytes, shorter than its 36-byte header", body.len())));
    }
    if body[2] != 0 || body[3] != 0 {
        return Err(FrameError("binary reserved bytes are nonzero".into()));
    }
    let position = u64::from_be_bytes(body[24..32].try_into().unwrap_or([0; 8]));
    if position > MAX_SAFE_INTEGER {
        return Err(FrameError("binary position exceeds 2^53 - 1".into()));
    }
    Ok(BinaryFrame {
        bin_type: body[0],
        flags: body[1],
        session_id: bytes_to_uuid(&body[4..20]),
        runtime_epoch: u32::from_be_bytes(body[20..24].try_into().unwrap_or([0; 4])),
        position,
        lease_gen: u32::from_be_bytes(body[32..36].try_into().unwrap_or([0; 4])),
        payload: body[BIN_HEADER..].to_vec(),
    })
}

/// M2 section 4.5 per-type rules; `allowed` lists the bin_types this receiver accepts.
pub fn check_binary_rules(frame: &BinaryFrame, allowed: &[u8]) -> Result<(), FrameError> {
    if !allowed.contains(&frame.bin_type) {
        return Err(FrameError(format!("bin_type 0x{:x} is unknown or travels the wrong direction", frame.bin_type)));
    }
    let allowed_flags = if frame.bin_type == BIN_MODEL_FEED { BIN_FLAG_REPLAY } else { 0 };
    if frame.flags & !allowed_flags != 0 {
        return Err(FrameError(format!("bin_flags 0x{:x} not allowed on bin_type 0x{:x}", frame.flags, frame.bin_type)));
    }
    if frame.bin_type != BIN_INPUT && frame.lease_gen != 0 {
        return Err(FrameError("lease_gen is nonzero off an input frame".into()));
    }
    let limit = if frame.bin_type == BIN_SNAPSHOT_CHUNK { MAX_SNAPSHOT_CHUNK } else { MAX_OUTPUT_CHUNK };
    if frame.payload.len() > limit {
        return Err(FrameError(format!("payload of {} bytes exceeds {limit}", frame.payload.len())));
    }
    Ok(())
}

/// Incremental frame reader. Any header violation is fatal: framing cannot resynchronize.
#[derive(Default)]
pub struct FrameDecoder {
    pending: Vec<u8>,
}

impl FrameDecoder {
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<RawFrame>, FrameError> {
        self.pending.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut offset = 0;
        while self.pending.len() - offset >= FRAME_HEADER {
            let p = &self.pending[offset..];
            let length = u32::from_be_bytes([p[0], p[1], p[2], p[3]]) as usize;
            let frame_type = p[4];
            if frame_type != FRAME_CONTROL && frame_type != FRAME_BINARY {
                return Err(FrameError(format!("frame_type 0x{frame_type:x} is unknown")));
            }
            if p[5] != 0 {
                return Err(FrameError("frame flags are nonzero".into()));
            }
            if p[6] != 0 || p[7] != 0 {
                return Err(FrameError("frame reserved bytes are nonzero".into()));
            }
            let limit = if frame_type == FRAME_CONTROL { MAX_CONTROL_BODY } else { MAX_BINARY_BODY };
            if length > limit {
                return Err(FrameError(format!("body_length {length} exceeds {limit}")));
            }
            if p.len() - FRAME_HEADER < length {
                break;
            }
            frames.push(RawFrame { frame_type, body: p[FRAME_HEADER..FRAME_HEADER + length].to_vec() });
            offset += FRAME_HEADER + length;
        }
        self.pending.drain(..offset);
        Ok(frames)
    }
}

/// Decodes a control body as strict UTF-8 JSON. None when it is not one JSON object.
///
/// JSON may escape a lone UTF-16 surrogate (`"\ud800"`), which JavaScript accepts
/// and serde_json refuses. Such a string is not well-formed Unicode, and M2
/// section 7.3 rule 2 refuses it in argv, cwd, and env. Each lone surrogate
/// escape becomes `\u0000`, which the same rule refuses, so the request still
/// parses and fails with E_INVALID_ARGUMENT as it does on the Node host.
pub fn parse_control_body(body: &[u8]) -> Option<serde_json::Map<String, Value>> {
    let cleaned = replace_lone_surrogates(body);
    match serde_json::from_slice::<Value>(cleaned.as_deref().unwrap_or(body)) {
        Ok(Value::Object(map)) => Some(map),
        _ => None,
    }
}

fn surrogate_at(body: &[u8], i: usize) -> Option<u16> {
    if body.get(i) != Some(&b'\\') || body.get(i + 1) != Some(&b'u') {
        return None;
    }
    let hex = std::str::from_utf8(body.get(i + 2..i + 6)?).ok()?;
    let unit = u16::from_str_radix(hex, 16).ok()?;
    (0xd800..=0xdfff).contains(&unit).then_some(unit)
}

fn replace_lone_surrogates(body: &[u8]) -> Option<Vec<u8>> {
    let mut lone = Vec::new();
    let mut i = 0;
    while i < body.len() {
        if body[i] != b'\\' {
            i += 1;
            continue;
        }
        match surrogate_at(body, i) {
            Some(high) if high < 0xdc00 => match surrogate_at(body, i + 6) {
                Some(low) if low >= 0xdc00 => i += 12,
                _ => {
                    lone.push(i);
                    i += 6;
                }
            },
            Some(_) => {
                lone.push(i);
                i += 6;
            }
            None => i += 2,
        }
    }
    if lone.is_empty() {
        return None;
    }
    let mut out = body.to_vec();
    for at in lone {
        out[at + 2..at + 6].copy_from_slice(b"0000");
    }
    Some(out)
}

#[cfg(test)]
#[path = "tests/frame.test.rs"]
mod tests;
