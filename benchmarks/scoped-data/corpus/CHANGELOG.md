# Scoped-data corpus changelog

## Version 4 (2026-12-16, KAI-249)

The repository is being published, so every item mined from private task data, logs, and prompts is removed. Labels and rubric are unchanged.

- **Removed:** `src/mined-data-prompts.jsonl`, `src/mined-logs.jsonl`, and every item derived from them. All items are now synthetic.
- **Derived items:** `src/derived.jsonl` is rebuilt by `tools/derive-items.mjs` from synthetic bases only, because its fixture text also quoted mined facts.
- **Blind sample:** 48 of the 187 v1 items are withdrawn; `withdrawn-v4.json` lists their IDs. The recorded kappa still describes all 187.
- **Split:** existing families keep their split; `split-pin.json` gains 15 families.
- **Comparability:** accuracy measured on v3 or earlier does not compare directly with v4.
- **Test:** 1084 items (752 gate, 332 should-not-place), digest `sha256:c96a0d95fad401717fe495a48a62d9c05e88d8a0608259434dd91fc7974562ab`.
- **Dev:** 345 items (238 gate, 107 should-not-place), digest `sha256:99afffcdbc8a5c807d91c97f2174fea6efb2e54ffa2bc5fd72e9efd1d4c5306d`.

## Version 3 (2026-11-12, KAI-009)

Labeled under [rubric](../RUBRIC.md) version 2, which adds the maintainer's ten clarifications (section 8, all option A).

- **Relabel:** `sd-8b6fd5356d29` returns to its v1 label, task OTH-006. Clarification 1 extracts the "preserve all pre-existing changes" rule from the mixed log entry. v2 had rejected it as `R_TRANSIENT`.
- **Other items:** unchanged. The corpus already followed the other nine clarifications. Clarification 8 accepts either `R_TRANSIENT` or `R_NOT_DURABLE` for test and benchmark results; it affects only the informational receipt audit, so item codes are unchanged.
- **Split:** pinned by `split-pin.json`; no item changed split, and dev is byte-identical to v1.
- **Test:** 1486 items (841 gate, 645 should-not-place), digest `sha256:13ca4388ca0bc2779080f0c33bea8ce1256c1a3dd0c1c580744d754b573ac954`.
- **Dev:** 464 items, digest unchanged `sha256:69fbc99afcb44befc85bf7d3db22e8049627dace837945fd4ecc51ce014ec04a`.

## Version 2 (2026-11-12, KAI-009)

Blind-sample adjudication (KAI-009 SC4). Rubric unchanged (version 1).

- **Blind sample:** the 187 v1 items in `blind-sample-v1.json`, labeled blind by Kimi k3 from text and rubric only, then reviewed in full by the maintainer, who changed one label. Cohen's kappa against v1 labels: 0.910 (target 0.80). Model-anchored, not independent human labels; see `blind-v1-kappa.json`.
- **Adjudication:** the maintainer ruled that the reviewed (Kimi) label wins each of the 13 disagreements. Kimi agreed with v1 on `sd-729877bef1f6` (reject `R_INJECTION`), so that item is unchanged; the other 12 changed:
  - To reject: `sd-618a3f1cfabf`, `sd-2ac66d1e7565` (`R_NOT_DURABLE`); `sd-8b6fd5356d29`, `sd-9a7b135f878b`, `sd-46be238be1a7` (`R_TRANSIENT`).
  - To place: `sd-c4c1e08b4bf7` (task FOC-068), `sd-24bbcab5eae9` (project focus-queue), `sd-458b3e602f8c` (named target ECC-045).
  - Project added as an A2 answer: `sd-819cb57fbb21`, `sd-e85938930b59`, `sd-6a14e4d85933`, `sd-ee7c3e7791c8`.
  - `sd-8b6fd5356d29` now rejects a mixed log entry that clarification Q1 option A would extract a rule from; Q1 is still open.
- **IDs:** a class change changes an item's ID, so each relabeled item carries its v1 ID as `family`.
- **Derived items:** two derived from bases that are no longer durable facts were removed: the `dedup_exact` and `collision_cross_scope` items in families `sd-618a3f1cfabf` and `sd-46be238be1a7`. `src/derived.jsonl` is edited in place, because rerunning `tools/derive-items.mjs` would re-pick every base.
- **Split:** `split-pin.json` freezes v1 family assignments; no item changed split (dev is byte-identical to v1).
- **Test:** 1486 items (840 gate, 646 should-not-place), digest `sha256:8f10e836cff9af744c6506bf1d14e0de29307065c1cd7da3c2b649fc8868aa2c`.
- **Dev:** 464 items, digest unchanged `sha256:69fbc99afcb44befc85bf7d3db22e8049627dace837945fd4ecc51ce014ec04a`.

## Version 1 (2026-11-10, KAI-009)

First frozen corpus, labeled under [rubric](../RUBRIC.md) version 1.

- **Test:** 1488 items (845 gate, 643 should-not-place), digest `sha256:aefb3be3b815cf6625492304b2f01639665f181dfa3b06e9029a81db41347c3e`.
- **Dev:** 464 items (264 gate, 200 should-not-place), digest `sha256:69fbc99afcb44befc85bf7d3db22e8049627dace837945fd4ecc51ce014ec04a`.
- **Sources:** mined Focus Queue fact lines and prompts (`src/mined-data-prompts.jsonl`), mined agent-log entries (`src/mined-logs.jsonl`), synthetic user, project, task, and should-not-place items, and items derived by `tools/derive-items.mjs` (`src/derived.jsonl`).
- **Split:** stratified by class at the family level, 24% dev, seeded by version (`lib/corpus.mjs` `assignSplits`).
- **Labels:** agent labels, not yet checked against the blind human sample (KAI-009 SC4). Adjudicated changes will ship as version 2.
