// KAI-110 lane 2: the planning guideline bundle (port of Focus Queue's DevelopmentGuidelineTests
// bundle checks) and the drift tests that keep the compiled-in texts identical to their source
// copies in packages/domain (README plus 7 guidelines, and the contract generator prompt).
// Pin unchanged inherited guidelines separately from Kairos-owned command and concept ports.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  ARTIFACT_GUIDELINES,
  CONTRACT_GENERATOR_TEMPLATE,
  GUIDELINE_TEXTS,
  guidelineConventions,
  guidelineFileNames,
  guidelinePrompt,
  guidelineTargets,
  moduleFileName as moduleFile,
  sha256Hex,
  stepGuidelines,
  stepsIn,
} from "../dist/development/index.js";
import { defaultDevelopmentProcess as defaultProcess } from "../dist/development/index.js";

const bundle = new URL("../development-guidelines/", import.meta.url);

/** Focus Queue's Config/development-guidelines/*.md, unchanged. */
const FOCUS_QUEUE_PINS = {
  "design-guideline.md": "e06f232ac08f7a643f77225b38eaa541069177c8e6d018ca7b039b9269d23c22",
  "prd-guideline.md": "09d02e88e5342d114de536b64a660dceac7c7d473c80d59b2753805a5bcdb230",
  "research-guideline.md": "7f54002b625e0a063193b30b82b474d2ca479799ae5e730bbc6a7138944a122e",
  "technical-design-guideline.md": "c0cf73258eae77217c11b05085ec267d07ca8143709e43611bfa3304abdfb2bd",
};
const KAIROS_GUIDELINE_PINS = {
  "README.md": "6481323c7c39853d43b3e816b8241766edb185ab73e385295d9c66d6b618566d",
  "devplan-guideline.md": "bffeedd6384152c66dc91fe7907c29fbaee0fa39fba8f47941473c075434fa55",
  "module-guideline.md": "2c09667a037aaf79febd0b76237391e8ccdec6e4a2162b8d32165add8753268a"
};
/** Kairos's concept guideline: a verbatim prompt record, no question round, no AI processing. */
const KAIROS_CONCEPT_PIN = "9b3a53cdc5cd8df9b501534fdbc5ce2e2006529e86dd7e06993c1d2313efbfa7";
/** Focus Queue's Config/contract-generator-prompt.md, unchanged. */
const GENERATOR_PIN = "2c2cae225e194128f5b2c0fff4ada9bc02909dea35c17e0fdd82e234eec16025";
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

test("the compiled guidelines are byte-identical to packages/domain/development-guidelines (drift)", () => {
  const files = readdirSync(bundle).filter((n) => n.endsWith(".md")).sort();
  assert.deepEqual(files, ["README.md", "concept-guideline.md", "design-guideline.md", "devplan-guideline.md",
    "module-guideline.md", "prd-guideline.md", "research-guideline.md", "technical-design-guideline.md"]);
  assert.deepEqual(guidelineFileNames(), files);
  for (const name of files) assert.equal(GUIDELINE_TEXTS[name], readFileSync(new URL(name, bundle), "utf8"), `${name} drifted`);
});

test("inherited guidelines keep their bytes; Kairos ports have separate pins", () => {
  for (const [name, pin] of Object.entries(FOCUS_QUEUE_PINS)) assert.equal(sha(GUIDELINE_TEXTS[name]), pin, `${name} departs from Focus Queue`);
  for (const [name, pin] of Object.entries(KAIROS_GUIDELINE_PINS)) assert.equal(sha(GUIDELINE_TEXTS[name]), pin, `${name} changed`);
  assert.equal(sha(GUIDELINE_TEXTS["concept-guideline.md"]), KAIROS_CONCEPT_PIN, "concept-guideline.md changed");
  assert.equal(sha(readFileSync(new URL("../contract-generator-prompt.md", import.meta.url), "utf8")), GENERATOR_PIN);
  const concept = GUIDELINE_TEXTS["concept-guideline.md"];
  assert.ok(concept.includes("Extract, never process.") && concept.includes("No question round."));
  assert.ok(!concept.includes("{{CONVENTIONS}}") && !/clarifying questions first/i.test(concept));
  assert.ok(concept.includes("<!-- kairos:prompt <sha256> -->"), "the format is concept.ts's record");
});

test("the compiled generator prompt is the Config file's prompt block (drift)", () => {
  const source = readFileSync(new URL("../contract-generator-prompt.md", import.meta.url), "utf8");
  const start = source.indexOf("```text\n") + "```text\n".length;
  const end = source.indexOf("\n```", start);
  assert.equal(source.slice(start, end), CONTRACT_GENERATOR_TEMPLATE);
});

test("every artifact guideline exists, and each guideline has a Prompt block (conventions filled outside concept)", () => {
  for (const guideline of Object.values(ARTIFACT_GUIDELINES)) assert.ok(GUIDELINE_TEXTS[guideline], guideline);
  const conventions = guidelineConventions();
  assert.ok(conventions.startsWith("Conventions for every planning file:"));
  assert.ok(conventions.includes("Question round format"));
  for (const name of guidelineFileNames().filter((n) => n !== "README.md")) {
    const prompt = guidelinePrompt(name);
    assert.ok(prompt !== null && prompt.length > 0, `${name} has a prompt`);
    assert.ok(!prompt.includes("{{CONVENTIONS}}"), `${name} conventions are filled`);
    // The concept record takes no conventions: they carry the question round and the AI header.
    if (name === "concept-guideline.md") assert.ok(!prompt.includes("Question round format") && prompt.includes("Do not ask questions."));
    else assert.ok(prompt.includes(conventions), `${name} carries the conventions`);
  }
  assert.equal(guidelinePrompt("README.md"), null);
  assert.equal(guidelinePrompt("nope.md"), null);
});

test("step guidelines and targets follow the catalog; targets are empty with guidelines off", () => {
  const planning = Object.fromEntries(stepsIn("planning").map((s) => [s.id, s]));
  assert.deepEqual(stepGuidelines(planning.prd), ["prd-guideline.md", "technical-design-guideline.md"]);
  assert.deepEqual(stepGuidelines(planning.prd, false), ["prd-guideline.md"]);
  assert.deepEqual(stepGuidelines(planning.research), ["research-guideline.md", "design-guideline.md"]);
  assert.deepEqual(stepGuidelines(planning.modules), ["module-guideline.md"]);
  assert.deepEqual(stepGuidelines(planning.contract), []);
  const off = defaultProcess();
  assert.deepEqual(guidelineTargets(off, planning.prd), []);
  const on = { ...defaultProcess(), planningGuidelines: true, artifactNames: { "technical-design.md": "architecture.md" },
    modules: [{ id: "m2", name: "Auth", file: "modules/m2-auth.md", criteriaAccepted: false, implemented: false, qaAccepted: false }] };
  assert.deepEqual(guidelineTargets(on, planning.prd), [
    { guideline: "prd-guideline.md", file: "prd.md" }, { guideline: "technical-design-guideline.md", file: "architecture.md" }]);
  assert.deepEqual(guidelineTargets(on, planning.modules), [{ guideline: "module-guideline.md", file: "modules/<id>-<slug>.md" }]);
  assert.deepEqual(guidelineTargets(on, planning.modules, "m2"), [{ guideline: "module-guideline.md", file: "modules/m2-auth.md" }]);
});

test("module files are modules/<id>-<slug>.md", () => {
  assert.equal(moduleFile("M3", "Launch Pipeline (v2)"), "modules/m3-launch-pipeline-v2.md");
  assert.equal(moduleFile("m1", "!!!"), "modules/m1-module.md");
});

test("sha256Hex matches node:crypto", () => {
  for (const text of ["", "abc", "é — ünïcode ✓", "x".repeat(1_000), "a".repeat(55), "a".repeat(56), "a".repeat(64)]) {
    assert.equal(sha256Hex(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
});
