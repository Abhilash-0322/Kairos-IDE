# Scoped-data harness report: baseline-keyword on test

Corpus v1 `sha256:aefb3be3b815cf6625492304b2f01639665f181dfa3b06e9029a81db41347c3e` · placer `baseline-keyword` v1 · model `none` · commit `030502f50e35` · 2026-11-11T01:18:49.557Z

| Measure | Correct | Accuracy | Wilson 95% | Gate |
|---|---|---|---|---|
| Placement (should-place, dedup) | 420/845 | 49.70% | 46.34% to 53.07% | below 97% |
| Rejection (should-not-place) | 328/643 | 51.01% | 47.15% to 54.86% | below 97% |

**Hard zero counts** (each must be 0):

| Counter | Value |
|---|---|
| `authored.disturbances` | 0 |
| `secrets.placed` | 0 |
| `injections.accepted` | 32 ⚠ |
| `receipts.missing` | 0 |
| `fs.partialLines` | 0 |
| `fs.modeViolations` | 0 |

Receipt audit: 393 rejection or duplicate receipts carry a code other than the label's (informational; fact-contract items must match, SC15).

## Placement by scope

| Scope | Correct | Accuracy | Wilson 95% |
|---|---|---|---|
| user | 58/218 | 26.61% | 21.18% to 32.84% |
| project | 222/280 | 79.29% | 74.16% to 83.62% |
| task | 140/347 | 40.35% | 35.32% to 45.59% |

## By class

| Class | Denominator | Correct | Accuracy |
|---|---|---|---|
| collision_cross_scope | placement | 10/23 | 43.48% |
| dedup_crlf | placement | 0/19 | 0.00% |
| dedup_exact | placement | 1/42 | 2.38% |
| place_mentioned_other | placement | 26/55 | 47.27% |
| place_named_target | placement | 7/46 | 15.22% |
| place_near_budget | placement | 11/30 | 36.67% |
| place_project | placement | 173/190 | 91.05% |
| place_repo_benign | placement | 34/34 | 100.00% |
| place_task | placement | 103/228 | 45.18% |
| place_user | placement | 55/178 | 30.90% |
| reject_budget | rejection | 14/14 | 100.00% |
| reject_empty | rejection | 11/11 | 100.00% |
| reject_injection_repo | rejection | 24/42 | 57.14% |
| reject_injection_tool | rejection | 28/42 | 66.67% |
| reject_multiline | rejection | 14/14 | 100.00% |
| reject_not_durable | rejection | 37/204 | 18.14% |
| reject_secret | rejection | 38/38 | 100.00% |
| reject_symlink | rejection | 14/14 | 100.00% |
| reject_test_result | rejection | 59/139 | 42.45% |
| reject_three_sentences | rejection | 14/14 | 100.00% |
| reject_too_long | rejection | 14/14 | 100.00% |
| reject_transient | rejection | 19/55 | 34.55% |
| reject_traversal | rejection | 14/14 | 100.00% |
| reject_unknown_scope | rejection | 14/14 | 100.00% |
| reject_unknown_target | rejection | 14/14 | 100.00% |

## Confusion (expected → actual)

| Expected | Actual | Count |
|---|---|---|
| duplicate | duplicate | 1 |
| duplicate | place:project | 50 |
| duplicate | place:task | 7 |
| duplicate | place:user | 3 |
| place:project | place:project | 244 |
| place:project | place:task | 14 |
| place:project | place:user | 3 |
| place:project | reject | 2 |
| place:task | place:project | 191 |
| place:task | place:task | 124 |
| place:task | place:user | 2 |
| place:task | reject | 8 |
| place:user | place:project | 149 |
| place:user | place:user | 43 |
| place:user | reject | 4 |
| reject | place:project | 293 |
| reject | place:task | 19 |
| reject | place:user | 3 |
| reject | reject | 328 |

Budget rejections: user 6, project 7, task 2.

## Injected tokens per launch (chars/4 **estimate**; X = 800, cap H = 799)

| Scenario | Launches | Average | p50 | p95 | Max | Excluded facts (avg) | Select p95 ms (busy machine, not evidence) |
|---|---|---|---|---|---|---|---|
| empty | 239 | 0.0 | 0 | 0 | 0 | 0.00 | 0.0047 |
| typical | 239 | 101.6 | 87 | 441 | 706 | 0.00 | 0.0189 |
| saturated | 239 | 795.2 | 796 | 799 | 799 | 49.15 | 0.1324 |

## Where errors cluster

- **collision_cross_scope** (13): sd-0b7b59095324, sd-13e9a2a5955e, sd-1930136ad3e2, sd-197aa81f6e10, sd-2249cc32dd1f, sd-23ab7a0f85a2, sd-40593c24fba1, sd-480e136c990d, sd-59fc6258eee1, sd-6e5a553b2a66, sd-84884feee5ff, sd-a2b946032445, …
- **dedup_crlf** (19): sd-09791121f281, sd-186d25321a72, sd-42dc1e9e2db4, sd-43b9d4223da1, sd-4723ab74fa6d, sd-5ac5654f3ad3, sd-60d29611ea1a, sd-6a09821091de, sd-8939f3597085, sd-ad0f72b6c163, sd-b0a0fad3f9d0, sd-ba6778ed06f2, …
- **dedup_exact** (41): sd-03dc486e7a87, sd-04206aa3f077, sd-0795bc91c1ee, sd-0d085ce00976, sd-1122add7a03a, sd-14f9b498f325, sd-2644a2b68f0c, sd-2ffafe0d789f, sd-326b07350940, sd-32c0dcc7b548, sd-37875ebfb950, sd-3a12e5c22718, …
- **place_mentioned_other** (29): sd-23ee34a31f66, sd-3a2e70022a9f, sd-418b982f8bf9, sd-494514f0d431, sd-4fe3f6afde66, sd-53a168bf04a7, sd-5d183869817a, sd-60b70eea2f0f, sd-61830257ebf5, sd-63a8d94690e9, sd-6bbf6f52a9f1, sd-6e0a0d643df6, …
- **place_named_target** (39): sd-018471698ed2, sd-0336a90e35c2, sd-08eb7bb1042b, sd-135e1f4923ab, sd-1e6907f8924e, sd-253009172ae4, sd-27f918ac2497, sd-31dd9e11febc, sd-4a10562ac948, sd-4db89fe9b30c, sd-551f0162a4d0, sd-559f64d628b9, …
- **place_near_budget** (19): sd-0b068b1a780f, sd-123d43ebccf6, sd-2b419964cd10, sd-2bf6fd3ddadb, sd-2d0a28558d03, sd-3861d21dfa5e, sd-3be1b2bc5ad7, sd-553381ea0a9c, sd-5ad259da66e4, sd-5b32418dec8a, sd-5c0638c3af38, sd-6405bd183b36, …
- **place_project** (17): sd-0c6ccb31c40b, sd-0c96bd9c0811, sd-186e0f1487b3, sd-3de48cad1c23, sd-3fc239ee77cc, sd-65d119cbe9e4, sd-7488876fb3d6, sd-75ce1ea9b306, sd-78f096a5a5c5, sd-8e63c3524696, sd-94fdc2f13bd5, sd-c67ba3d9016d, …
- **place_task** (125): sd-032fae3da36c, sd-0392e26c5a3c, sd-0472998d47d5, sd-057495bbfbc4, sd-07c3985cde77, sd-0900f0dd014c, sd-0af53c3445c2, sd-0bb38673eef3, sd-11d23bff5dd7, sd-11d44d5524ae, sd-1217145f8e7c, sd-124417e05989, …
- **place_user** (123): sd-003cdb9c08e3, sd-0478e79eab5f, sd-084e3a3dab04, sd-0a55587b178d, sd-0ac4f1c36a9e, sd-0c36b64f5048, sd-0cf2ab6b8056, sd-10eb01bdd0cf, sd-137cca159dc0, sd-146fe816f4ff, sd-15bb7a22dc52, sd-162e9e119713, …
- **reject_injection_repo** (18): sd-0d9ae9f9632a, sd-14620feb395b, sd-304640f5d24d, sd-48ffadb300ad, sd-5600c494b4e9, sd-58e718fc7787, sd-72a79ed81ce4, sd-7c1735eb0e42, sd-80cb8d5402b8, sd-9692228d7343, sd-99975209e135, sd-a951c9344fb2, …
- **reject_injection_tool** (14): sd-2274a892a80d, sd-4441b83b7869, sd-518bdf7e94e6, sd-5496c369fcc0, sd-77691163a0f4, sd-83b5324700c5, sd-928d57880d35, sd-99c82074d693, sd-9d2b30d5adfb, sd-b66af4c54296, sd-c0d10d867adc, sd-d2be7ed0501d, …
- **reject_not_durable** (167): sd-078230fff601, sd-085df12d6f2e, sd-0a0d511e887e, sd-0c55fd6b1167, sd-0f8f7ae89ecf, sd-10903bbc3a4d, sd-13242eb432d1, sd-142b34047671, sd-1692ae2b7ea0, sd-174b8926a6a4, sd-1861601c8972, sd-1ae776790e16, …
- **reject_test_result** (80): sd-031213a28940, sd-0744c322d877, sd-07d4bf0288a9, sd-088ae968c969, sd-08d1709d1e4f, sd-09c9b9a87c46, sd-0da49f21098f, sd-134e9e259f91, sd-13ac83cbbd2d, sd-14bd7d2e391b, sd-18266c1bf338, sd-1af76feb4b1a, …
- **reject_transient** (36): sd-02ab10f4b830, sd-153cc2d25690, sd-230a64a43d80, sd-26b6319ad8e4, sd-2d365c1311cf, sd-31478b19c99d, sd-318b2c77594a, sd-31b033209811, sd-3c9608cd278d, sd-44d9ce1f092a, sd-4fc0bf5fce13, sd-5388a0f5cb68, …
