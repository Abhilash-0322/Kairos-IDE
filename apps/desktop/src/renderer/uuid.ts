// UUIDv7 for view_id and command_id (M15 sections 2 and 6.5): time-ordered,
// so a journal reads in creation order. RFC 9562 section 5.7 layout: a 48-bit
// big-endian Unix millisecond timestamp, version 7, 12 random bits, variant
// 0b10, then 62 random bits. String order equals timestamp order.
export function uuidv7(now: number = Date.now(), fill: (bytes: Uint8Array<ArrayBuffer>) => void = (bytes) => { crypto.getRandomValues(bytes); }): string {
  const bytes = new Uint8Array(16);
  fill(bytes);
  let ms = Math.floor(now);
  for (let i = 5; i >= 0; i -= 1) {
    bytes[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
