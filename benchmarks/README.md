# Benchmarks and the result format

Every conformance or benchmark run emits one JSON result. KAI-006, KAI-007, KAI-009, and KAI-011 compare these files, so the format is small and strict.

## Result format

- **Schema:** `result-schema/result.v1.schema.json`. It requires commit, platform, hardware, power mode, fixture digest, and variance, plus `suite`, `recordedAt`, and `measurements`.
- **Raw samples:** `measurements[].samples` holds every sample, never a summary.
- **Suite-specific facts:** use `labels`, such as `corpusDigest`, `placerId`, or `modelId`. A field every suite compares belongs in the schema instead.
- **Validate a file:** `pnpm --filter @kairos/benchmarks run validate <absolute-path.json>`
- **From code:** `import { validateResult } from "@kairos/benchmarks/result-schema"`

## Changing the schema

- Adding an optional field keeps the version.
- Removing or renaming a field, or making a field required, needs a new version: add `result.v2.schema.json` and `result.v2.fields.json`, keep v1, and raise `CURRENT_SCHEMA_VERSION`.
- `result.v1.fields.json` locks the v1 field list. A test fails if a locked field disappears without a bump.
- `samples/consumer-v1.json` stays pinned to v1 and must always validate.

## System info

`pnpm run system-info` prints a schema-valid result for the current machine and validates it. Set `KAIROS_LANE` to the lane label; it defaults to `local`. Values the machine does not report stay `null` or `unknown`.

`windows-2025` always records `proxyFor: "windows-11-x64"`. Those results never count as Windows 11 results.

## Where raw results live

| Result | Location | Retention |
|---|---|---|
| Feeds a published table or a gate | `benchmarks/results/<suite>/<yyyy-mm-dd>-<lane>-<short-sha>.json`, committed | Permanent. Never edited or rewritten; a correction is a new run. |
| Local CI run | `benchmarks/results/ci-local/<yyyy-mm-dd>-<lane>-<short-sha>-<hhmmss>.json`; the log stays in `.ci-local/` | Commit a run only when it backs a gate. Otherwise delete it. |
| Routine hosted CI output, while parked | GitHub Actions artifact | 90 days, then gone. |

KAI-011 recomputes published tables only from committed files, because artifacts expire and a private repository's artifacts need a login. A test validates every committed result. `ci-local` results store pass or fail in `labels.result`, and step durations as measurements. Keep each file under 1 MiB. If a suite needs more, raise it before committing, because Git history keeps every byte.

## Fixtures

`benchmarks/fixtures/` and `conformance/fixtures/` are byte-exact. `.gitattributes` disables line-ending conversion there, and `conformance/test/fixtures.test.mjs` checks their SHA-256 on every lane. `fixtureDigest` hashes the set a run consumed.
