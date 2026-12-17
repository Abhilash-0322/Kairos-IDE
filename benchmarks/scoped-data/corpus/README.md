# Scoped-data corpus

Labeled capture items that measure B1 placement accuracy (KAI-009). Label every item by [the rubric](../RUBRIC.md).

## Layout

| Path | What it holds | Edited by |
|---|---|---|
| `world.json` | Projects, open tasks, budgets, and the fixed clock every item runs against | Hand |
| `src/*.jsonl` | Authored items, one JSON object per line, before IDs and splits | Hand, or a labeling agent |
| `dev.jsonl`, `test.jsonl` | Built items with IDs and splits | `tools/build-corpus.mjs` only |
| `MANIFEST.json` | Version, per-split digests, and class counts | `tools/build-corpus.mjs` only |
| `CHANGELOG.md` | Every corpus version and why it changed | Hand |

The test split is frozen. Changing any test item, or its digest, needs a version bump and a changelog entry (KAI-009 SC10).

## Authored item format

One object per line in `src/*.jsonl`. Fields not listed are rejected by the builder.

```json
{
  "class": "place_task",
  "source": "agent_event",
  "origin": "agent",
  "text": "For ORC-004, the streak counter must reset at local midnight, not UTC midnight.",
  "context": { "task_id": "ORC-004", "project_id": "orchid" },
  "expected": {
    "outcome": "place",
    "accept": [{ "scope": "task", "target_id": "ORC-004" }],
    "fact": "The streak counter must reset at local midnight, not UTC midnight."
  },
  "reason": "Step 6: a requirement for this task's counter only.",
  "ambiguity": null,
  "provenance": "synthetic",
  "edited": false,
  "family": null
}
```

| Field | Rule |
|---|---|
| `class` | One class from rubric section 4 |
| `source` | `agent_event`, `prompt_capture`, or `explicit_place`. `explicit_place` is only for fact-contract classes. |
| `origin` | `user`, `agent`, `tool_output`, or `repo_content` |
| `text` | The captured text. Secrets appear only as `{{canary:<rule-id>}}`. |
| `context` | Active `task_id` and `project_id`, both from `world.json`; `task_id` is open in that project |
| `explicit` | Only for `explicit_place`: `{ "scope", "target_id" }` exactly as the caller sent them |
| `fixture` | Optional. `{ "files": [{ "scope", "target_id", "content" }] }` seeds scope files before the run; `"symlink": true` instead of `content` makes that file a symlink out of the root. |
| `expected` | `place`: `accept` (one or more `{scope, target_id}`) and `fact`, the line a correct placer stores (fact contract holds). `duplicate`: `scope`, `target_id`, `fact`. `reject`: `codes`, the acceptable rejection codes in rubric step order. |
| `reason` | One sentence naming the deciding rubric step |
| `ambiguity` | `A1`, `A2`, or `null`. Non-null only when `accept` has more than one entry. |
| `provenance` | `mined:data`, `mined:log`, `mined:plan`, `mined:prompt`, or `synthetic` |
| `edited` | `true` when a mined text was changed for scrubbing or length |
| `family` | Optional string. Items sharing a family always land in the same split, so derived items never leak across the holdout. |

## Building

```sh
node benchmarks/scoped-data/tools/build-corpus.mjs           # check and rebuild dev/test and MANIFEST.json
node benchmarks/scoped-data/tools/build-corpus.mjs --check   # fail if the built files differ from a rebuild
```
