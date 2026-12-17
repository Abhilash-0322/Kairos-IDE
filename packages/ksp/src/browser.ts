// The browser-safe entry (`@kairos/ksp/browser`): the M2 codec on `Uint8Array`,
// KSP's version, errors, registry core, and the client on a transport, with no
// Node built-ins, `Buffer`, or `process`. The webview runs this behind the Rust
// relay (M13 section 9.3). Schema documents for a validating registry are a
// separate import (`@kairos/ksp/browser/schemas`) so a bundle pays for them only
// when it asks. test/browser-entry.test.mjs proves the import graph stays clean.
export * from "./pty/codec.js";
export { LIMITS, PROTOCOL as PTY_PROTOCOL, RING_EVENT_OVERHEAD, type Limits } from "./pty/limits.js";
export * from "./ksp/version.js";
export * from "./ksp/errors.js";
export * from "./ksp/binary-rules.js";
export * from "./ksp/registry-core.js";
export { SCHEMA_KEYWORDS, SchemaValidator, type Json, type SchemaDocuments, type Violation } from "./schema-validator.js";
export * from "./ksp/transport.js";
export * from "./ksp/channel-transport.js";
export * from "./ksp/client-core.js";
export * from "./ksp/lease-ask.js";
export type * from "./ksp/types.generated.js";
export { KSP_MESSAGE_TYPES } from "./ksp/types.generated.js";
