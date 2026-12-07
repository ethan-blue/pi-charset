# Performance Methodology and Windows ABBA Benchmark Report

This document reports reproducible interleaved **ABBA** benchmarks (`A1 -> B1 -> B2 -> A2`) with pooled raw-sample quantiles on Windows (`win32`, NTFS `D:` verified via `Get-Volume`, Node `v24.18.0`), without extrapolating, averaging per-process medians into false pooled metrics, or multiplying unrelated microbenchmark ratios.

## 1. Verified Write ABBA on Windows NTFS (`test/perf/compare-write.mjs`)

Comparing exact official `v0.1.11` (`2afc7a75e77a5fb67bcb7a3d74cf2be47d832546`) against the write-hardened candidate (single-file `wx` claim, cached root creation with live validation, combined adjacent preflight `lstat`, validated no-op fast path, default `fh.sync()` and Gate 2 preserved). Every write uses exact 32 KiB / 1 MiB GBK+CRLF payloads, explicit `expectedVersion`, and independent post-write byte/version checks across 4 independent child processes (`A1 -> B1 -> B2 -> A2`, 5 warmup + 31 formal samples per process = **62 pooled raw samples** per variant and workload):

| Workload (Windows `D:` NTFS) | `v0.1.11` pooled p50 / p95 (ms) | Candidate pooled p50 / p95 (ms) | No-op Undo Retained Bytes | Delta (p50 / p95) |
| :--- | :---: | :---: | :---: | :---: |
| 32 KiB GBK+CRLF changed write | 8.053 / 9.311 | **7.512 / 8.249** | — | **-6.7% / -11.4%** |
| 1 MiB GBK+CRLF changed write | 19.218 / 20.357 | **18.119 / 19.827** | — | **-5.7% / -2.6%** |
| 32 KiB GBK+CRLF no-op write | 7.961 / 8.495 | **3.335 / 4.196** | 1,179,648 B → **0 B** | **2.39× / 2.02× faster** |
| 1 MiB GBK+CRLF no-op write | 19.045 / 20.118 | **11.842 / 13.098** | 33,554,432 B → **0 B** | **1.61× / 1.54× faster** |

> Historical attribution note: earlier `v0.1.11` aggregate `review-io.mjs` figures (`9.274 / 9.385 ms`, mean of two process medians `9.330 ms`) did not record raw per-sample traces or phase partitions, so total delta across versions should not be attributed solely to any single syscall or fixed hardware `fsync` lower bound. Use `test/perf/compare-write.mjs` for pooled raw-sample evidence.

## 2. Line Index & Outline Microbenchmarks (`test/perf/review-line-access.mjs`)

Comparing `v0.1.10` (`054a403`) vs bidirectional `SourceLines` + `lastSpan` cache (`win32`, Node `v24.18.0`, `A1 -> B1 -> B2 -> A2`):

| Workload | `v0.1.10` A1 / A2 p50 (ms) | Candidate B1 / B2 p50 (ms) | Candidate p95 (ms) | Speedup (p50) |
| :--- | :---: | :---: | :---: | :---: |
| 50,000-line CRLF reverse sweep (`SourceLines`) | 48.366 / 49.419 | 2.100 / 2.054 | 2.481 / 2.280 | **23.5× faster** |
| 50,000× repeated worst-case lookup (`idx % 256 == 255`) | 89.841 / 92.216 | 0.648 / 0.627 | 0.693 / 0.743 | **142.7× faster** |
| 50,000-line CRLF forward sweep (`SourceLines`) | 1.099 / 1.143 | 1.119 / 1.109 | 1.356 / 1.367 | **1.01× (flat)** |
| 5,000 multiline C functions outline (~35k lines) | 17.466 / 17.998 | 9.891 / 9.777 | 10.288 / 10.175 | **1.80× faster** |

## 3. Reproducing Locally & in CI

```bash
npm run build
node test/perf/compare-write.mjs --baseline <v0.1.11-worktree> --candidate . --work-root <ntfs-dir> --out write-abba-ntfs.json --samples 31 --warmup 5 --sizes 32768,1048576 --require-ntfs
```

A manual GitHub Actions workflow (`.github/workflows/write-performance.yml`) also runs the exact same driver on `windows-latest` (`--require-ntfs`) and/or `ubuntu-latest` against pinned `v0.1.11` (`2afc7a75e77a5fb67bcb7a3d74cf2be47d832546`).
