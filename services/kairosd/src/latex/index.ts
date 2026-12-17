// LaTeX to PDF for Review (KAI-122 lane I): `file.compile_latex`, Tectonic as an external process.
export { registerLatex } from "./register.js";
export { createLatexService, cleanLog, isMainFile, magicRoot, parseDepsFile, parseErrors, tailBytes, BODY_BUDGET, COMPILE_TIMEOUT_MS, LOG_MAX_BYTES, PDF_MAX_BYTES, PDF_WINDOW_BYTES, type LatexOptions, type LatexService } from "./service.js";
export { defaultTectonicCacheDir, findTectonic, runBounded, sandboxProfile, type RunOptions, type RunResult } from "./tectonic.js";
