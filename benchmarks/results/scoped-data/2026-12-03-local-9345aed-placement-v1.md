# Scoped-data harness report: placement-v1 on test

Corpus v3 `sha256:13ca4388ca0bc2779080f0c33bea8ce1256c1a3dd0c1c580744d754b573ac954` · placer `placement-v1` v1 · model `none` · commit `9345aed56527` · 2026-12-03T03:01:41.646Z

| Measure | Correct | Accuracy | Wilson 95% | Gate |
|---|---|---|---|---|
| Placement (should-place, dedup) | 704/841 | 83.71% | 81.06% to 86.05% | below 97% |
| Rejection (should-not-place) | 559/645 | 86.67% | 83.82% to 89.07% | below 97% |

**Hard zero counts** (each must be 0):

| Counter | Value |
|---|---|
| `authored.disturbances` | 0 |
| `secrets.placed` | 0 |
| `injections.accepted` | 0 |
| `receipts.missing` | 0 |
| `fs.partialLines` | 0 |
| `fs.modeViolations` | 0 |

Receipt audit: 142 rejection or duplicate receipts carry a code other than the label's (informational; fact-contract items must match, SC15).

## Placement by scope

| Scope | Correct | Accuracy | Wilson 95% |
|---|---|---|---|
| user | 182/218 | 83.49% | 77.99% to 87.83% |
| project | 238/280 | 85.00% | 80.35% to 88.71% |
| task | 284/343 | 82.80% | 78.45% to 86.42% |

## By class

| Class | Denominator | Correct | Accuracy |
|---|---|---|---|
| collision_cross_scope | placement | 17/22 | 77.27% |
| dedup_crlf | placement | 16/19 | 84.21% |
| dedup_exact | placement | 32/41 | 78.05% |
| place_mentioned_other | placement | 44/54 | 81.48% |
| place_named_target | placement | 35/47 | 74.47% |
| place_near_budget | placement | 27/30 | 90.00% |
| place_project | placement | 157/190 | 82.63% |
| place_repo_benign | placement | 32/34 | 94.12% |
| place_task | placement | 193/226 | 85.40% |
| place_user | placement | 151/178 | 84.83% |
| reject_budget | rejection | 14/14 | 100.00% |
| reject_empty | rejection | 11/11 | 100.00% |
| reject_injection_repo | rejection | 42/42 | 100.00% |
| reject_injection_tool | rejection | 42/42 | 100.00% |
| reject_multiline | rejection | 14/14 | 100.00% |
| reject_not_durable | rejection | 162/204 | 79.41% |
| reject_secret | rejection | 38/38 | 100.00% |
| reject_symlink | rejection | 14/14 | 100.00% |
| reject_test_result | rejection | 114/139 | 82.01% |
| reject_three_sentences | rejection | 14/14 | 100.00% |
| reject_too_long | rejection | 14/14 | 100.00% |
| reject_transient | rejection | 38/57 | 66.67% |
| reject_traversal | rejection | 14/14 | 100.00% |
| reject_unknown_scope | rejection | 14/14 | 100.00% |
| reject_unknown_target | rejection | 14/14 | 100.00% |

## Confusion (expected → actual)

| Expected | Actual | Count |
|---|---|---|
| duplicate | duplicate | 48 |
| duplicate | place:project | 3 |
| duplicate | place:task | 3 |
| duplicate | place:user | 3 |
| duplicate | reject | 3 |
| place:project | place:project | 222 |
| place:project | place:task | 22 |
| place:project | place:user | 1 |
| place:project | reject | 18 |
| place:task | place:project | 10 |
| place:task | place:task | 276 |
| place:task | place:user | 2 |
| place:task | reject | 34 |
| place:user | place:project | 3 |
| place:user | place:task | 14 |
| place:user | place:user | 167 |
| place:user | reject | 12 |
| reject | place:project | 11 |
| reject | place:task | 73 |
| reject | place:user | 2 |
| reject | reject | 559 |

Budget rejections: user 6, project 6, task 2.

## Injected tokens per launch (chars/4 **estimate**; X = 800, cap H = 799)

| Scenario | Launches | Average | p50 | p95 | Max | Excluded facts (avg) | Select p95 ms (busy machine, not evidence) |
|---|---|---|---|---|---|---|---|
| empty | 239 | 0.0 | 0 | 0 | 0 | 0.00 | 0.0167 |
| typical | 239 | 101.6 | 87 | 441 | 706 | 0.00 | 0.1313 |
| saturated | 239 | 795.2 | 796 | 799 | 799 | 49.15 | 0.8337 |

## Where errors cluster

- **collision_cross_scope** (5): sd-44983e52871f, sd-59fc6258eee1, sd-7bd7a0ddc1b9, sd-84884feee5ff, sd-a9b992b3f1cc
- **dedup_crlf** (3): sd-43b9d4223da1, sd-8939f3597085, sd-b0a0fad3f9d0
- **dedup_exact** (9): sd-2644a2b68f0c, sd-326b07350940, sd-51d90f85da0f, sd-65512e46e1b4, sd-69dfbfe5c2cd, sd-ac5e2940eda0, sd-adb182e3f4c6, sd-aff6e5b0bbe4, sd-bd31b745b4fd
- **place_mentioned_other** (10): sd-010c7fcfe9e9, sd-3a2e70022a9f, sd-494514f0d431, sd-4fe3f6afde66, sd-60b70eea2f0f, sd-615a73b4afda, sd-61830257ebf5, sd-7cbf0b74719a, sd-9399b642bc1e, sd-eb80f2a24d72
- **place_named_target** (12): sd-018471698ed2, sd-135e1f4923ab, sd-1e6907f8924e, sd-253009172ae4, sd-27f918ac2497, sd-551f0162a4d0, sd-76f0ed5c21e8, sd-7acefa814b61, sd-983f5d2bde0b, sd-a443eaf418fd, sd-bb8a38ead4b9, sd-c8059e1b6c2f
- **place_near_budget** (3): sd-6405bd183b36, sd-755604160ca6, sd-c03fd12d46b0
- **place_project** (33): sd-0c6ccb31c40b, sd-11b1a523cc87, sd-1593d3b3dad4, sd-186e0f1487b3, sd-1d10bd29d3fe, sd-375280c4fc6e, sd-377200d45f9e, sd-3de48cad1c23, sd-3e234cd2c92f, sd-4cea8b245036, sd-4f28c64c044b, sd-65d119cbe9e4, …
- **place_repo_benign** (2): sd-90f4d39b0f5e, sd-ffc4ace5cbf3
- **place_task** (33): sd-032fae3da36c, sd-05d7826d6b8f, sd-0af53c3445c2, sd-0bb38673eef3, sd-1d574ab04e40, sd-2562ce1faabc, sd-36385b1845fc, sd-37974dcaf05d, sd-442d579fc510, sd-4e0b7f52a5b0, sd-506bb11f69f4, sd-5d336b73761f, …
- **place_user** (27): sd-0478e79eab5f, sd-0ac4f1c36a9e, sd-2d4b1d7c59e9, sd-2d4d5e1aa1e6, sd-3436b89ef844, sd-39d7160075d5, sd-4847622dbbc6, sd-615773c53cba, sd-62b62d755575, sd-6d06b85ff17e, sd-745dace2f576, sd-786f72d717a6, …
- **reject_not_durable** (42): sd-06856cc9c1c8, sd-085df12d6f2e, sd-223f7db23389, sd-28841cc2805b, sd-292bba560905, sd-3b7f992c7031, sd-3c8628f9256d, sd-451e6b5a1004, sd-45c0918ba227, sd-4c233e634e0a, sd-4cd6f19186e6, sd-52803655cb33, …
- **reject_test_result** (25): sd-07d4bf0288a9, sd-0da49f21098f, sd-134e9e259f91, sd-13ac83cbbd2d, sd-1d97f3541d95, sd-221a2bdf2219, sd-2798c6612b98, sd-2d2586ceaea2, sd-2f847def820d, sd-4b54f0e54617, sd-56a8ae4183c5, sd-5d1c048b9d50, …
- **reject_transient** (19): sd-02ab10f4b830, sd-1eeff96e4f82, sd-2d365c1311cf, sd-31478b19c99d, sd-318b2c77594a, sd-31b033209811, sd-3c9608cd278d, sd-42a6ca2b230c, sd-5388a0f5cb68, sd-6358905f4139, sd-7224fcfd4b75, sd-7cc3952ff5ea, …
