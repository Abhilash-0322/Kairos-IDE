// `@kairos/ksp/browser/schemas`: the KSP v1 schema documents compiled into the
// bundle, and a registry over them, for a webview client that validates what
// it receives (M4 section 4.4). No Node built-ins.
import { KspRegistryCore } from "./ksp/registry-core.js";
import { KSP_SCHEMA_DOCUMENTS } from "./ksp/schema-documents.generated.js";

export { KSP_SCHEMA_DOCUMENTS };

let shared: KspRegistryCore | undefined;
/** The registry over the bundled KSP v1 schemas, built once. */
export function kspBrowserRegistry(): KspRegistryCore {
  shared ??= new KspRegistryCore(KSP_SCHEMA_DOCUMENTS);
  return shared;
}
