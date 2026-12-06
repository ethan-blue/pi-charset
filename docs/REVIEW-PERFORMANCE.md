# Performance Methodology and Windows ABBA Benchmark Report

This document reports reproducible interleaved **ABBA** benchmarks (`A1 -> B1 -> B2 -> A2`) comparing clean `v0.1.10` (`054a403`) against the hardened candidate build on the same Windows workstation (`win32`, Node `v24.18.0`), without extrapolating or multiplying unrelated microbenchmark ratios.

## 1. Line Index & Outline Microbenchmarks (`test/perf/review-line-access.mjs`)

Root cause fixed in `src/edit/hashline.ts` (`SourceLines`): in `v0.1.10`, `at(index)` advanced `cursorLine` to `index + 1`, so every reverse lookup (`index - 1`), repeated lookup (`at(i)` twice), or `buildFileOutline` lookahead (`tailAfterBalancedParen` peeking ahead and returning to `idx + 1`) triggered `cursorLine > index` and reset to `block * 256`, rescanning up to 255 lines per access.

Adding bidirectional scanning (`indexOf("\n")` forward / `lastIndexOf("\n")` backward from the nearest of `{ cursor, prevCheckpoint, nextCheckpoint/EOF }`) plus an O(1) `lastSpan` cache eliminates that pathological rescan:

| Workload | `v0.1.10` A1 / A2 p50 (ms) | Candidate B1 / B2 p50 (ms) | Candidate p95 (ms) | Speedup (p50) |
| :--- | :---: | :---: | :---: | :---: |
| 50,000-line CRLF reverse sweep (`SourceLines`) | 48.366 / 49.419 (avg **48.893**) | 2.100 / 2.054 (avg **2.077**) | 2.481 / 2.280 | **23.5× faster** |
| 50,000× repeated worst-case lookup (`idx % 256 == 255`) | 89.841 / 92.216 (avg **91.029**) | 0.648 / 0.627 (avg **0.638**) | 0.693 / 0.743 | **142.7× faster** |
| 50,000-line CRLF forward sweep (`SourceLines`) | 1.099 / 1.143 (avg **1.121**) | 1.119 / 1.109 (avg **1.114**) | 1.356 / 1.367 | **1.01× (flat)** |
| 5,000 multiline C functions outline (~35k lines) | 17.466 / 17.998 (avg **17.732**) | 9.891 / 9.777 (avg **9.834**) | 10.288 / 10.175 | **1.80× faster** |

## 2. End-to-End I/O & Cold Startup Benchmarks (`test/perf/review-io.mjs`)

Real disk I/O, NTFS metadata operations, and Node process startup are **not** accelerated by 100× or 10,000×. Furthermore, cross-process cooperative locking (`mkdir` + `owner.json` + verified cleanup) adds a measurable, explicit NTFS safety cost on each verified write:

| Workload | `v0.1.10` A1 / A2 p50 (ms) | Candidate B1 / B2 p50 (ms) | Candidate p95 (ms) | Delta (p50) |
| :--- | :---: | :---: | :---: | :---: |
| Cached 32 KiB GBK+CRLF read | 0.050 / 0.053 (avg **0.052**) | 0.025 / 0.070 (avg **0.048**) | 2.044 / 0.109 | **flat (~0.05ms)** |
| Cached 1 MiB GBK+CRLF read | 0.019 / 0.020 (avg **0.020**) | 0.025 / 0.022 (avg **0.024**) | 0.063 / 0.037 | **flat (~0.02ms)** |
| Verified 32 KiB GBK+CRLF write | 7.470 / 7.624 (avg **7.547**) | 9.274 / 9.385 (avg **9.330**) | 10.331 / 10.064 | **+1.78ms (+23.6%, cross-process lock)** |
| Verified 1 MiB GBK+CRLF write | 20.365 / 21.627 (avg **20.996**) | 22.724 / 23.539 (avg **23.132**) | 23.777 / 24.744 | **+2.14ms (+10.2%, cross-process lock)** |
| Cold MCP startup (`initialize` + `tools/list`) | 117.364 / 116.314 (avg **116.839**) | 113.682 / 112.043 (avg **112.863**) | 117.591 / 113.907 | **-3.4% (~113ms)** |

## 3. Reproducing Locally

```bash
npm run build
CHARSET_DIST=./dist node test/perf/review-line-access.mjs
CHARSET_DIST=./dist node test/perf/review-io.mjs
```

To run a full ABBA comparison against `v0.1.10`, build commit `054a403` in a detached git worktree and alternate `CHARSET_DIST=<baseline>/dist` and `CHARSET_DIST=./dist` in `A1 -> B1 -> B2 -> A2` order.
