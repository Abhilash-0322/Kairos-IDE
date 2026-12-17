// The single implementation of the M2 host wire format (M2 section 4), shared
// by the Node PTY host and, later, kairosd. A Rust host implements the same bytes.
export * from "./frame.js";
export * from "./limits.js";
export { SCHEMA_DIR, SchemaRegistry } from "./schema.js";
