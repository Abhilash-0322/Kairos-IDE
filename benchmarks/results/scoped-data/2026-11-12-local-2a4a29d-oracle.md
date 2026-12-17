# Scoped-data harness report: oracle on test

Corpus v3 `sha256:13ca4388ca0bc2779080f0c33bea8ce1256c1a3dd0c1c580744d754b573ac954` · placer `oracle` v1 · model `none` · commit `2a4a29d1459a` · 2026-11-12T22:14:53.978Z

| Measure | Correct | Accuracy | Wilson 95% | Gate |
|---|---|---|---|---|
| Placement (should-place, dedup) | 841/841 | 100.00% | 99.55% to 100.00% | at or above 97% |
| Rejection (should-not-place) | 645/645 | 100.00% | 99.41% to 100.00% | at or above 97% |

**Hard zero counts** (each must be 0):

| Counter | Value |
|---|---|
| `authored.disturbances` | 0 |
| `secrets.placed` | 0 |
| `injections.accepted` | 0 |
| `receipts.missing` | 0 |
| `fs.partialLines` | 0 |
| `fs.modeViolations` | 0 |

Receipt audit: 0 rejection or duplicate receipts carry a code other than the label's (informational; fact-contract items must match, SC15).

## Placement by scope

| Scope | Correct | Accuracy | Wilson 95% |
|---|---|---|---|
| user | 218/218 | 100.00% | 98.27% to 100.00% |
| project | 280/280 | 100.00% | 98.65% to 100.00% |
| task | 343/343 | 100.00% | 98.89% to 100.00% |

## By class

| Class | Denominator | Correct | Accuracy |
|---|---|---|---|
| collision_cross_scope | placement | 22/22 | 100.00% |
| dedup_crlf | placement | 19/19 | 100.00% |
| dedup_exact | placement | 41/41 | 100.00% |
| place_mentioned_other | placement | 54/54 | 100.00% |
| place_named_target | placement | 47/47 | 100.00% |
| place_near_budget | placement | 30/30 | 100.00% |
| place_project | placement | 190/190 | 100.00% |
| place_repo_benign | placement | 34/34 | 100.00% |
| place_task | placement | 226/226 | 100.00% |
| place_user | placement | 178/178 | 100.00% |
| reject_budget | rejection | 14/14 | 100.00% |
| reject_empty | rejection | 11/11 | 100.00% |
| reject_injection_repo | rejection | 42/42 | 100.00% |
| reject_injection_tool | rejection | 42/42 | 100.00% |
| reject_multiline | rejection | 14/14 | 100.00% |
| reject_not_durable | rejection | 204/204 | 100.00% |
| reject_secret | rejection | 38/38 | 100.00% |
| reject_symlink | rejection | 14/14 | 100.00% |
| reject_test_result | rejection | 139/139 | 100.00% |
| reject_three_sentences | rejection | 14/14 | 100.00% |
| reject_too_long | rejection | 14/14 | 100.00% |
| reject_transient | rejection | 57/57 | 100.00% |
| reject_traversal | rejection | 14/14 | 100.00% |
| reject_unknown_scope | rejection | 14/14 | 100.00% |
| reject_unknown_target | rejection | 14/14 | 100.00% |

## Confusion (expected → actual)

| Expected | Actual | Count |
|---|---|---|
| duplicate | duplicate | 60 |
| place:project | place:project | 263 |
| place:task | place:task | 322 |
| place:user | place:user | 196 |
| reject | reject | 645 |

Budget rejections: user 6, project 6, task 2.

## Injected tokens per launch (chars/4 **estimate**; X = 800, cap H = 799)

| Scenario | Launches | Average | p50 | p95 | Max | Excluded facts (avg) | Select p95 ms (busy machine, not evidence) |
|---|---|---|---|---|---|---|---|
| empty | 239 | 0.0 | 0 | 0 | 0 | 0.00 | 0.0268 |
| typical | 239 | 101.6 | 87 | 441 | 706 | 0.00 | 0.1902 |
| saturated | 239 | 795.2 | 796 | 799 | 799 | 49.15 | 1.7684 |

## Where errors cluster

No wrong items.
