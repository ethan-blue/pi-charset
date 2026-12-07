# 性能基准方法论与 Windows NTFS ABBA 实测报告

本文档记录在 Windows 工作站（`win32`、`Get-Volume` 确认为 `D:` NTFS 卷、Node `v24.18.0`）上采用交错 **ABBA** 顺序（`A1 -> B1 -> B2 -> A2`）合并全部原始样本计算分位数的可复现对比实测，绝不把两个进程的中位数简单平均后当作合并分位数，也不把局部热点倍数夸大为整机或端到端提速。

## 1. Windows NTFS 校验写入 ABBA 实测（`test/perf/compare-write.mjs`）

相对正式 `v0.1.11`（`2afc7a75e77a5fb67bcb7a3d74cf2be47d832546`）的对比（单文件 `wx` 协作锁、带实时校验的锁根缓存、合并一次相邻重复初检 `lstat`、完整验证后的无变更快速返回，默认保留 `fh.sync()` 与 Gate 2 写后回读）。所有样本使用精确 32 KiB / 1 MiB GBK+CRLF 负载、显式 `expectedVersion` 与独立字节/版本校验，4 个独立子进程（`A1 -> B1 -> B2 -> A2`），每进程 5 次预热 + 31 次正式样本 = 每变体每场景 **62 个合并原始样本**：

| 场景（Windows `D:` NTFS） | `v0.1.11` 合并 p50 / p95 (ms) | 候选合并 p50 / p95 (ms) | 连续 36 次无变更撤销日志占用 | 变化（p50 / p95） |
| :--- | :---: | :---: | :---: | :---: |
| 32 KiB GBK+CRLF 实际改写 | 8.053 / 9.311 | **7.512 / 8.249** | — | **-6.7% / -11.4%** |
| 1 MiB GBK+CRLF 实际改写 | 19.218 / 20.357 | **18.119 / 19.827** | — | **-5.7% / -2.6%** |
| 32 KiB GBK+CRLF 相同内容（no-op） | 7.961 / 8.495 | **3.335 / 4.196** | 1,179,648 B → **0 B** | **快 2.39× / 2.02×** |
| 1 MiB GBK+CRLF 相同内容（no-op） | 19.045 / 20.118 | **11.842 / 13.098** | 33,554,432 B → **0 B** | **快 1.61× / 1.54×** |

> 历史归因更正说明：早期 `v0.1.11` 的 `review-io.mjs` 汇总数字（`9.274 / 9.385 ms`，两进程中位数均值 `9.330 ms`）未保存原始逐次样本与分阶段 trace，因此不能将版本间总差值单独归因于某个固定 syscall 或固定 `fsync` 毫秒下限；后续均以 `test/perf/compare-write.mjs` 的合并原始样本为准。

## 2. 行索引与代码大纲微基准（`test/perf/review-line-access.mjs`）

`v0.1.10`（`054a403`）与双向 `SourceLines` + `lastSpan` 缓存对比（`win32`、Node `v24.18.0`、`A1 -> B1 -> B2 -> A2`）：

| 测试项 | `v0.1.10` A1 / A2 p50 (ms) | 加固版 B1 / B2 p50 (ms) | 加固版 p95 (ms) | 速度对比（p50） |
| :--- | :---: | :---: | :---: | :---: |
| 50,000 行 CRLF 逆向遍历（`SourceLines`） | 48.366 / 49.419 | 2.100 / 2.054 | 2.481 / 2.280 | **快 23.5×** |
| 50,000 次最坏检查点重复访问（`idx % 256 == 255`） | 89.841 / 92.216 | 0.648 / 0.627 | 0.693 / 0.743 | **快 142.7×** |
| 50,000 行 CRLF 正向遍历（`SourceLines`） | 1.099 / 1.143 | 1.119 / 1.109 | 1.356 / 1.367 | **1.01×（持平无回退）** |
| 5,000 个多行 C 函数大纲（约 3.5 万行） | 17.466 / 17.998 | 9.891 / 9.777 | 10.288 / 10.175 | **快 1.80×** |

## 3. 本地与 CI 复现方法

```bash
npm run build
node test/perf/compare-write.mjs --baseline <v0.1.11-worktree> --candidate . --work-root <ntfs-dir> --out write-abba-ntfs.json --samples 31 --warmup 5 --sizes 32768,1048576 --require-ntfs
```

仓库同时提供手动 GitHub Actions 工作流（`.github/workflows/write-performance.yml`），固定 `v0.1.11`（`2afc7a75e77a5fb67bcb7a3d74cf2be47d832546`）基线并在 `windows-latest`（强制 `--require-ntfs`）和/或 `ubuntu-latest` 上输出完整原始 JSON。
