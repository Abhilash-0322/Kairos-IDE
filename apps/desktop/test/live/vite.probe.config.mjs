// Probe Vite config for live dev-app runs (KAI-056): the normal renderer
// config plus a dev-server plugin that relays commands to the webview's
// dev-probe.ts over the HMR socket and appends every webview report to
// $KAIROS_PROBE_OUT (JSONL). Run through tauri dev's --config override, so
// neither vite.config.ts nor tauri.conf.json changes:
//   tauri dev --config '{"build":{"beforeDevCommand":"pnpm exec vite --config test/live/vite.probe.config.mjs"}}'
// The driver (test/live/probe-client.mjs) talks to POST /__kairos_probe.
import { appendFileSync } from "node:fs";
import { mergeConfig } from "vite";
import base from "../../vite.config.ts";

function kairosProbe() {
  const out = process.env.KAIROS_PROBE_OUT;
  const record = (entry) => { if (out) appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`); };
  let nextId = 1;
  const waiting = new Map();
  return {
    name: "kairos-probe",
    apply: "serve",
    configureServer(server) {
      server.hot.on("kairos:probe:event", (data) => record({ type: "event", ...data }));
      server.hot.on("kairos:probe:reply", (data) => {
        const done = waiting.get(data.id);
        if (done) { waiting.delete(data.id); done(data.result); }
      });
      // KAI-062: the UI-kill run arms each trial here (POST, JSON or "{}" to disarm); the page asks for it on load over HMR.
      let arm = {};
      server.hot.on("kairos:probe:arm-request", (_data, client) => client.send("kairos:probe:arm", arm));
      server.middlewares.use("/__kairos_probe_arm", (req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          if (req.method === "POST") {
            try { arm = JSON.parse(body || "{}"); } catch { res.statusCode = 400; res.end("bad json"); return; }
            record({ type: "arm", arm });
          }
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(arm));
        });
      });
      server.middlewares.use("/__kairos_probe", (req, res) => {
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", () => {
          let command;
          try { command = JSON.parse(body || "{}"); } catch { res.statusCode = 400; res.end("bad json"); return; }
          const id = nextId++;
          const timer = setTimeout(() => {
            waiting.delete(id);
            res.statusCode = 504;
            res.end(JSON.stringify({ error: "no reply from the webview" }));
          }, 10_000);
          waiting.set(id, (result) => {
            clearTimeout(timer);
            record({ type: "reply", command, result });
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(result));
          });
          server.hot.send("kairos:probe:cmd", { id, ...command });
        });
      });
    },
  };
}

// KAI-062: KAIROS_PROBE_PORT moves the server off 5173, so a live run never collides with another agent's dev server.
const port = process.env.KAIROS_PROBE_PORT ? Number(process.env.KAIROS_PROBE_PORT) : null;

export default mergeConfig(base, {
  define: { "import.meta.env.VITE_KAIROS_PROBE": JSON.stringify("1") },
  plugins: [kairosProbe()],
  ...(port === null ? {} : { server: { port, strictPort: true } }),
});
