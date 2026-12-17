// KAI-110 lane 1: an in-memory stand-in for Focus Queue's DevelopmentProcessStore, so the ported
// store tests run against the pure operations. kairosd's DevelopmentStore (file, lock, 0600,
// symlink refusal) has its own tests in services/kairosd/test/development-store.test.mjs.
import { cloneDevelopmentProcess, defaultDevelopmentProcess, sameDevelopmentProcess } from "../dist/development/index.js";

export function memoryStore() {
  let saved = null;
  let writes = 0;
  return {
    load: () => (saved === null ? null : cloneDevelopmentProcess(saved)),
    get writes() { return writes; },
    /** Swift `mutate`: missing starts from the default process; a throw leaves the saved state untouched. */
    mutate(body) {
      const existed = saved !== null;
      const process = existed ? cloneDevelopmentProcess(saved) : defaultDevelopmentProcess();
      const original = cloneDevelopmentProcess(process);
      body(process);
      if (existed && sameDevelopmentProcess(process, original)) return process;
      saved = cloneDevelopmentProcess(process);
      writes += 1;
      return cloneDevelopmentProcess(process);
    },
  };
}
