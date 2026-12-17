// @kairos/library: the M7 agent resource library (docs/modules/m7-library.md). The blob store,
// secret gates, export bundle, and the storage handler module kairosd registers.
export const packageName = "@kairos/library";

export { BlobStore, sha256, type PutResult, type Verification } from "./blob-store.js";
export { basenameOf, blobPath, DIGEST, isTextMediaType, MAX_NAME_BYTES, mediaTypeFor, unsafeName } from "./paths.js";
export { isBinary, redactSecrets, refusedSource, scanSecrets, SECRET_RULES, type SecretFinding, type SourceRefusal } from "./secrets.js";
export {
  BUNDLE_FORMAT,
  BUNDLE_VERSION,
  MANIFEST,
  TASK_FILES,
  validateBundle,
  writeBundle,
  type BundleScope,
  type BundleScopeKind,
  type DesignDoc,
  type Excluded,
  type ExportInput,
  type ExportResult,
  type Manifest,
  type ManifestFile,
  type ValidationError,
  type ValidationReport,
} from "./bundle.js";
export {
  ARTIFACT_KINDS,
  artifactView,
  defaultRetention,
  DOC_ROLES,
  LIBRARY_COMMANDS,
  LIBRARY_HANDLER_MODULE,
  LIBRARY_QUERIES,
  linkView,
  MODULE_ID,
  normalizeModuleId,
  PRODUCER_KINDS,
  RETENTION_CLASSES,
  type ArtifactKind,
  type ArtifactRow,
  type ArtifactView,
  type CommitArgs,
  type CommitResult,
  type DeleteResult,
  type LinkRow,
  type LibraryScope,
  type LinkView,
  type ProjectBrief,
  type RetentionClass,
  type TaskBrief,
} from "./store.js";
