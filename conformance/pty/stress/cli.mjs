// Runs one stress, timing, or comparison gate (GATES.md section 3).
// Usage: pnpm run heavy -- --label "KAI-006 <gate>" -- node conformance/pty/stress/cli.mjs <gate> [--runs N]
// The cell comes from KAIROS_PTY_HOST (node, rust). KAIROS_RECORD=1 writes results
// under benchmarks/results/pty-conformance/. Exit 0 only when every run passes.
const GATES = {
  G2: "./repeat.mjs",
  G3: "./exit-payload.mjs",
  G4: "./flood-memory.mjs",
  G5: "./echo-latency.mjs",
  G6: "./cancellation.mjs",
  G7: "./leak.mjs",
  G8: "./backpressure.mjs",
  G9: "./driver-death.mjs",
  G10: "./ordering.mjs",
  G11: "./slow-viewer.mjs",
  G12: "./fencing.mjs",
  G13: "./input-bound.mjs",
  G14: "./exit-flags.mjs",
  LOG: "./log-rotation.mjs",
  R9: "./compare.mjs",
};

const [gate, ...rest] = process.argv.slice(2);
if (!GATES[gate]) {
  console.error(`usage: cli.mjs <${Object.keys(GATES).join("|")}> [--runs N]`);
  process.exit(2);
}
const runs = rest.includes("--runs") ? Number(rest[rest.indexOf("--runs") + 1]) : gate === "G2" || gate === "R9" ? 1 : 3;
const { run } = await import(GATES[gate]);
let failures = 0;
for (let index = 1; index <= runs; index += 1) {
  console.log(`== ${gate} run ${index}/${runs}`);
  try {
    if (!(await run({ index, args: rest }))) {
      failures += 1;
    }
  } catch (error) {
    failures += 1;
    console.log(`FAIL ${gate} run ${index}: ${error.stack ?? error}`);
  }
}
console.log(`${gate}: ${runs - failures}/${runs} runs passed`);
process.exit(failures === 0 ? 0 : 1);
