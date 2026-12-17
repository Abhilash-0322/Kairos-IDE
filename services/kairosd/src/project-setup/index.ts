// KAI-110 lane 3: the project wizard (Focus Queue's ProjectCreationWizard backend), loaded at step 4.
import { delimiter } from "node:path";
import { findGh } from "@kairos/git";
import { candidateDirs, SYSTEM_DIRS } from "../launch/resolve-binary.js";
import type { StorageCodeMap } from "../ksp/identity.js";
import type { ReceiptedStorage } from "../ksp/receipted.js";
import { standInDevelopmentStore, type DevelopmentStore } from "./development-stand-in.js";
import { createProjectSetupKsp, type ChooseRunner, type ProjectSetupKsp } from "./ksp.js";
import { defaultRunner, ProjectSetupService } from "./service.js";

export { registerProjectSetup } from "./register.js";
export type { ProjectSetupKsp } from "./ksp.js";

/**
 * gh for the wizard: KAIROS_GH when set, else the folders kairosd searches for provider CLIs
 * (~/.local/bin, Homebrew, /usr/local/bin, ...) and then PATH. A launchd kairosd's PATH is
 * /usr/bin:/bin:/usr/sbin:/sbin, which never holds Homebrew's gh.
 */
export function locateGh(env: Record<string, string | undefined>, systemDirs: readonly string[] = SYSTEM_DIRS): string | null {
  const explicit = env["KAIROS_GH"];
  return findGh({ ...env, PATH: candidateDirs("gh", env, systemDirs).join(delimiter) }, explicit === undefined || explicit === "" ? null : explicit);
}

export function createProjectSetup(options: {
  support: string; storage: ReceiptedStorage; codes: StorageCodeMap; machineId: string; gitPath: string;
  env: Record<string, string | undefined>;
  /** Lane 1's store once it lands; the stand-in until then. */
  development?: DevelopmentStore;
  /** Test hook: replaces the macOS folder dialog behind `project.choose_path`. */
  chooser?: ChooseRunner;
}): ProjectSetupKsp {
  const ghPath = locateGh(options.env);
  const service = new ProjectSetupService({ support: options.support, runner: defaultRunner({ ghPath, env: options.env }), ghPath, gitPath: options.gitPath });
  return createProjectSetupKsp({
    support: options.support, storage: options.storage, codes: options.codes, service,
    development: options.development ?? standInDevelopmentStore({ support: options.support }),
    machineId: options.machineId, gitPath: options.gitPath, env: options.env,
    ...(options.chooser === undefined ? {} : { chooser: options.chooser }),
  });
}
