// Page entry. It reports the engine, then runs one mode chosen by run.mjs:
//   jobs   the six KAI-007 real-xterm jobs from ../../xterm-jobs.mjs, unchanged
//   webgl  WebGL renderer, forced context loss, and DOM fallback (webgl.mjs)
//   drill  the human IME and clipboard drill (drill.mjs)
import "./globals.mjs";
import { done, say as send } from "./report.mjs";

const say = (value) => {
  noteSummary(value);
  return send(value);
};

const params = globalThis.__KAI_HARNESS ?? {};

function webglInfo() {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return { webgl2: false };
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  const info = { webgl2: true, renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER) };
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return info;
}

document.addEventListener("securitypolicyviolation", (e) => {
  say({ csp_violation: { directive: e.violatedDirective, blocked: e.blockedURI, sample: e.sample, source: e.sourceFile, line: e.lineNumber } });
});
window.addEventListener("error", (e) => say({ page_error: `${e.message}\n${e.error?.stack ?? ""}` }));
window.addEventListener("unhandledrejection", (e) => say({ page_error: `${e.reason?.message ?? e.reason}\n${e.reason?.stack ?? ""}` }));

// A heartbeat names the page's state each minute, so a hang shows where it
// stopped and whether timers still run (a suspended page sends none).
let lastSummary = null;
const started = performance.now();
setInterval(() => {
  say({ heartbeat: { s: Math.round((performance.now() - started) / 1000), visibility: document.visibilityState, has_focus: document.hasFocus(), last_summary: lastSummary?.slice(0, 160) ?? null } });
}, 60_000);
export const noteSummary = (value) => {
  if (value && typeof value.summary === "string") lastSummary = value.summary;
};

async function main() {
  const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? null;
  say({
    engine: {
      user_agent: navigator.userAgent,
      visibility: document.visibilityState,
      has_focus: document.hasFocus(),
      device_pixel_ratio: devicePixelRatio,
      page_csp: csp,
      object_prototype_frozen: Object.isFrozen(Object.prototype),
      ...webglInfo(),
    },
    params,
  });
  const mode = params.mode ?? "jobs";
  let result;
  if (mode === "jobs") {
    const jobs = await import("../../xterm-jobs.mjs");
    // A comma list runs several jobs in one launch, merged like run("all").
    const outcome = {};
    for (const name of String(params.job ?? "all").split(",")) Object.assign(outcome, (await jobs.run(name, say)).outcome);
    result = { ok: Object.values(outcome).every((r) => r.ok), outcome };
    const { webglStats } = await import("./shims/module.mjs");
    say({ renderer: params.renderer ?? "dom", webgl_stats: webglStats });
    // WebGL on means every opened terminal ran on WebGL; a load error or an
    // unplanned context loss would silently test the DOM renderer instead.
    if (params.renderer === "webgl" && (webglStats.loaded !== webglStats.opened || webglStats.load_errors > 0 || webglStats.context_losses > 0)) {
      say({ summary: `FAIL webgl renderer coverage: ${webglStats.loaded} of ${webglStats.opened} terminals on WebGL, ${webglStats.load_errors} load errors, ${webglStats.context_losses} context losses` });
      result = { ...result, ok: false, webgl_coverage: false };
    }
  } else if (mode === "webgl") {
    const { runWebgl } = await import("./webgl.mjs");
    result = await runWebgl(params, say);
  } else if (mode === "drill") {
    const { runDrill } = await import("./drill.mjs");
    result = await runDrill(params, say);
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
  say({ final: true, ...result });
  await done(result.ok ? 0 : 1);
}

main().catch(async (error) => {
  // WebKit's stack omits the message; report both.
  say({ final: true, ok: false, error: `${error?.name ?? "Error"}: ${error?.message ?? error}\n${error?.stack ?? ""}` });
  await done(2);
});
