// KAI-091 QA Vite config (lane 8): KAI-056's probe config (dev-probe.ts and
// POST /__kairos_probe) plus this lane's generic UI probe (qa-probe.js and
// POST /__kairos_qa), on its own port so a QA run never collides with another
// agent's dev server on 5173. run.mjs starts it and points tauri dev at it
// (build.devUrl and the dev CSP's ws:// origin follow KAI091_QA_PORT).
import { appendFileSync } from "node:fs";
import { mergeConfig } from "vite";
import probe from "../vite.probe.config.mjs";

const port = Number(process.env.KAI091_QA_PORT ?? 5240);

function kai091Qa() {
  const out = process.env.KAIROS_PROBE_OUT;
  const record = (entry) => { if (out) appendFileSync(out, `${JSON.stringify({ at: new Date().toISOString(), qa: true, ...entry })}\n`); };
  let nextId = 1;
  const waiting = new Map();
  return {
    name: "kai091-qa",
    apply: "serve",
    transformIndexHtml() {
      return [{ tag: "script", attrs: { type: "module", src: "/test/live/kai091-qa/qa-probe.js" }, injectTo: "body" }];
    },
    configureServer(server) {
      server.hot.on("kairos:qa:loaded", (data) => record({ type: "loaded", ...data }));
      server.hot.on("kairos:qa:reply", (data) => {
        const done = waiting.get(data.id);
        if (done) { waiting.delete(data.id); done(data.result); }
      });
      server.middlewares.use("/__kairos_qa", (req, res) => {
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
            if (command.op !== "snapshot") record({ type: "reply", command, result });
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(result));
          });
          server.hot.send("kairos:qa:cmd", { id, ...command });
        });
      });
    },
  };
}

export default mergeConfig(probe, {
  server: { port, strictPort: true },
  plugins: [kai091Qa()],
});
