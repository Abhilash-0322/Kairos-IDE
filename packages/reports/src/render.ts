// M11 section 3: the Markdown artifact, rendered from the JSON document only.
import type { ReportDocument, TokenTotals } from "./generate.js";
import type { Summary } from "./stats.js";

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return "–";
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(v < 10 ? 2 : 1);
  return String(v).replace(/\|/g, "\\|").replace(/[\r\n]+/g, " ");
};

export function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return "_None._\n";
  return [`| ${headers.join(" | ")} |`, `|${headers.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n") + "\n";
}

const pct = (v: unknown): string => (typeof v === "number" ? `${(v * 100).toFixed(1)}%` : "–");
const tokenCells = (t: TokenTotals): unknown[] => [t.estimated_input_tokens, t.reported_input_tokens, t.reported_output_tokens, t.cached_input_tokens];
const TOKEN_HEADERS = ["Estimated input (chars/4)", "Reported input", "Reported output", "Cached input"];

type Obj = Record<string, unknown>;
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? (v as Obj[]) : []);

function userBody(d: Obj): string {
  const totals = d["totals"] as Obj;
  const out: string[] = [];
  out.push("## Summary\n");
  out.push(table(["Tasks", "Agents launched", "Agents active", "Sessions started", "Completions verified", "Completions claimed (unverified)", "Attention raised", "Attention resolved", "Attention open"], [[totals["tasks"], totals["agents_launched"], totals["agents_active"], totals["sessions_started"], totals["completions_verified"], totals["completions_claimed"], totals["attention_raised"], totals["attention_resolved"], totals["attention_open"]]]));
  out.push("\n### Token spend\n");
  out.push(table([...TOKEN_HEADERS, "Provider turns", "Launches"], [[...tokenCells(totals["tokens"] as TokenTotals), (totals["tokens"] as TokenTotals).provider_turns, (totals["tokens"] as TokenTotals).launches]]));
  out.push("\nEstimates are chars/4 and are never added to provider-reported counts.\n");
  out.push("\n## Per project\n");
  out.push(table(["Project", "Tasks", "Agents launched", "Completions verified", "Claimed", "Attention raised", ...TOKEN_HEADERS], arr(d["projects"]).map((p) => [p["name"], p["tasks"], p["agents_launched"], p["completions_verified"], p["completions_claimed"], p["attention_raised"], ...tokenCells(p["tokens"] as TokenTotals)])));
  out.push("\n## Per day\n");
  out.push(table(["Day", "Agents launched", "Sessions started", "Completions verified", "Claimed", "Attention raised", "Attention resolved", ...TOKEN_HEADERS], arr(d["days"]).map((x) => [x["day"], x["agents_launched"], x["sessions_started"], x["completions_verified"], x["completions_claimed"], x["attention_raised"], x["attention_resolved"], ...tokenCells(x["tokens"] as TokenTotals)])));
  out.push("\n## Per task\n");
  for (const t of arr(d["tasks"])) {
    out.push(`\n### ${cell(t["key"])}: ${cell(t["title"])}\n`);
    out.push(`Status ${cell(t["status"])}; project ${cell(t["project_name"])}; agents launched ${cell(t["agents_launched"])}, active ${cell(t["agents_active"])}; sessions started ${cell(t["sessions_started"])}\n`);
    const completions = arr(t["completions"]);
    if (completions.length > 0) {
      out.push("\nCompletions:\n");
      out.push(table(["When", "Evidence", "Review", "Validation artifacts"], completions.map((c) => [c["at"], c["evidence"], c["review_state"], c["validation_artifacts"]])));
    }
    const kinds = Object.entries((t["attention_by_kind"] as Record<string, number>) ?? {});
    if (kinds.length > 0) out.push(`\nAttention raised: ${kinds.map(([k, n]) => `${k} ${n}`).join(", ")}; open ${cell(t["attention_open"])}\n`);
    out.push(`\nTokens: ${TOKEN_HEADERS.map((h, i) => `${h.toLowerCase()} ${cell(tokenCells(t["tokens"] as TokenTotals)[i])}`).join("; ")}\n`);
  }
  const tr = d["transcripts"] as Obj | null;
  if (tr !== null && tr !== undefined) {
    out.push("\n## Transcript-side usage\n");
    out.push(table(["Day", "Turns", "Uncached input", "Cache read", "Cache write", "Output"], Object.entries((tr["by_day"] as Record<string, Obj>) ?? {}).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, v["turns"], v["uncached_input"], v["cache_read"], v["cache_write"], v["output"]])));
  }
  return out.join("");
}

function tokenBody(d: Obj): string {
  const out: string[] = [];
  const live = d["live"] as Obj;
  out.push("## Live usage in the period\n");
  out.push(table(["Provider", "Model", ...TOKEN_HEADERS, "Turns"], arr(live["by_provider_model"]).map((r) => [r["provider"], r["model"], ...tokenCells(r as unknown as TokenTotals), r["provider_turns"]])));
  out.push(`\nCache hit rate (cached ÷ reported input): ${pct(live["cache_hit_rate"])}\n`);
  out.push(`\n## Kairos per-launch context overhead (target X = ${cell(d["x_target_tokens"])} tokens)\n`);
  out.push(table(["Day", "Launches", "Mean injected (chars/4)", "Target"], arr(live["launch_overhead_by_day"]).map((r) => [r["day"], r["launches"], r["mean_estimated_tokens"], r["x_target"]])));
  const b = d["benchmark"] as Obj | null;
  out.push("\n## Benchmark fixtures\n");
  if (b === null) out.push("_No committed token-usage result._\n");
  else {
    out.push(`Result ${cell(b["file"])}; commit ${cell(String(b["commit"]).slice(0, 12))}; ${cell(b["hardware"])}; ${cell(b["recorded_at"])}; machine ${cell(b["quiet_state"])}\n\n`);
    out.push(table(["Measurement", "Fixture", "Unit", "n", "Median", "CV"], arr(b["measurements"]).map((m) => [m["name"], (m["labels"] as Obj)["fixture"] ?? "", m["unit"], (m["summary"] as Summary).n, m["median"], m["cv"]])));
  }
  out.push("\n## Overhead over time\n");
  out.push(table(["Recorded", "Commit", "Measurement", "Median"], arr(d["history"]).flatMap((h) => arr(h["overhead"]).map((o) => [h["recorded_at"], String(h["commit"]).slice(0, 12), o["name"], o["median"]]))));
  return out.join("");
}

function performanceBody(d: Obj): string {
  const e = d["evaluation"] as Obj | null;
  if (e === null) return "_No committed budget-suite evaluation yet. Every §5.2 row is unmeasured._\n";
  const out = [`Evaluation ${cell(e["file"])}; commit ${cell(String(e["commit"]).slice(0, 12))}; ${cell(e["hardware"])}; ${cell(e["platform"])}; power ${cell(e["power"])}; ${cell(e["recorded_at"])}; machine ${cell(e["quiet_state"])}; suite ${cell(d["result"])}\n\n`];
  out.push("### Rows\n\n");
  out.push(table(["§5.2 row", "Disposition"], Object.entries((d["row_dispositions"] as Record<string, unknown>) ?? {}).map(([k, v]) => [k, v])));
  out.push("\n### Checks\n\n");
  out.push(table(["Row", "Check", "Budget", "Statistic", "Measured", "Unit", "Disposition", "Proxy", "Machine", "Source"], arr(d["rows"]).map((r) => [r["row"], r["check"], r["budget"], r["statistic"], r["value"], r["unit"], r["disposition"], r["proxy"], r["quiet_state"], r["source"]])));
  const un = arr(d["unmeasured"]);
  if (un.length > 0) out.push("\n### Unmeasured checks\n\n" + table(["Check", "Disposition", "Note"], un.map((u) => [u["check"], u["disposition"], u["note"]])));
  if (arr(d["rows"]).some((r) => r["quiet_state"] !== "quiet")) out.push("\nRows whose machine is not `quiet` were measured outside a quiet window (agents or load present). They are night measurements, not quiet-window evidence.\n");
  out.push("\nBudgets are targets, not gates: `band` and `tuning` rows are tuning items; only `regression` (or an invalid result) fails the suite.\n");
  return out.join("");
}

function latencyBody(d: Obj): string {
  const out: string[] = [];
  for (const w of arr(d["workloads"])) {
    out.push(`\n## ${cell(w["sessions"])} session${w["sessions"] === 1 ? "" : "s"}\n`);
    const r = w["result"] as Obj | null;
    if (r === null) {
      out.push("_No committed latency result for this workload._\n");
      continue;
    }
    out.push(`Result ${cell(r["file"])}; commit ${cell(String(r["commit"]).slice(0, 12))}; ${cell(r["hardware"])}; ${cell(r["recorded_at"])}; machine ${cell(r["quiet_state"])}\n\n`);
    out.push(table(["Metric", "n", "p50 ms", "p95 ms", "p99 ms", "Disposition", "Method"], arr(w["metrics"]).map((m) => {
      const s = m["summary"] as Summary;
      return [m["name"], s.n, s.p50, s.p95, s.p99, m["disposition"], m["method"]];
    })));
  }
  out.push("\nPercentiles are nearest-rank on the raw samples. `proxy` rows are measured at the KSP client, below the renderer.\n");
  return out.join("");
}

function provenanceBody(doc: ReportDocument): string {
  const p = doc.provenance;
  const out = ["\n---\n\n## Provenance\n\n"];
  out.push(`Generated ${p.generated_at} by Kairos ${p.kairos_commit ?? "(unknown commit)"}.\n\n`);
  if (p.queries.length > 0) out.push(table(["Query", "Rows"], p.queries.map((q) => [q.name, q.rows])));
  if (p.files.length > 0) out.push("\n" + table(["Result file", "SHA-256", "Commit", "Recorded", "Hardware"], p.files.map((f) => [f.file, f.sha256.slice(0, 16), f.commit.slice(0, 12), f.recorded_at, f.hardware])));
  if (p.transcripts !== null) out.push(`\nTranscript scan: ${p.transcripts.sessions} sessions, ${p.transcripts.files_read} files read, ${p.transcripts.files_skipped} skipped, ${p.transcripts.bytes_read} bytes.\n`);
  if (p.skipped_result_files > 0) out.push(`\n${p.skipped_result_files} result files were skipped as unreadable or not result.v1.\n`);
  for (const n of p.notes) out.push(`\n- ${n}`);
  const dq = (doc.data["data_quality"] as string[] | undefined) ?? [];
  if (dq.length > 0) out.push(`\n\n### Data-quality warnings\n\n${dq.map((w) => `- ${w}`).join("\n")}\n`);
  return out.join("");
}

export function renderMarkdown(doc: ReportDocument): string {
  const scope = doc.scope.type === "all" ? "all projects" : `${doc.scope.type} ${doc.scope.id}`;
  const head = `# ${doc.title}\n\n${scope}; ${doc.period.from} to ${doc.period.to}\n\n`;
  const body = doc.kind === "user" ? userBody(doc.data) : doc.kind === "token_usage" ? tokenBody(doc.data) : doc.kind === "performance" ? performanceBody(doc.data) : latencyBody(doc.data);
  return `${head}${body}${provenanceBody(doc)}\n`;
}
