## Matched lock benchmarks after the ownership fix · 2026-12-09

Windows x64 on NTFS. All four MCP servers used the same 32,768-byte GBK/CRLF fixture. Each fresh process ran three warmups and 15 measured iterations. Rotating four orders yielded 60 samples per operation and arm. Mutations supplied `expectedVersion`; disk bytes and returned versions were checked outside the timed call. Values below are p50 / p95 milliseconds.

| Operation | v0.2.3 Rust | Candidate Rust | v0.2.3 Node | Candidate Node |
| --- | ---: | ---: | ---: | ---: |
| Read | 0.33 / 0.54 | 0.33 / 0.45 | 1.56 / 2.25 | 1.71 / 2.48 |
| Version-checked write | 12.34 / 14.19 | 12.57 / 13.82 | 8.66 / 9.96 | 8.75 / 10.96 |
| Unchanged write | 5.30 / 6.41 | 1.21 / 1.69 | 4.51 / 5.39 | 4.74 / 5.78 |
| Version-checked edit | 12.35 / 13.51 | 12.68 / 13.79 | 9.24 / 10.55 | 9.56 / 11.29 |

The candidate Rust unchanged write was 4.38× faster at the median. Median changed writes and edits took 1.8% and 2.6% longer. The measurements do not isolate signing or antivirus effects.

After building the candidate, run from the repository root. The arguments are the v0.2.3 Rust, candidate Rust, v0.2.3 Node and candidate Node MCP entrypoints, in order.

```powershell
$env:PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC = "0"
node test/perf/native-review-v022.mjs "$env:APPDATA/npm/node_modules/pi-charset/bin/pi-charset-mcp-win32-x64.exe" rust/target/release/pi-charset-mcp.exe "$env:APPDATA/npm/node_modules/pi-charset/tools/pi-charset-mcp.mjs" tools/pi-charset-mcp.mjs
```

Raw samples and artifact hashes in the repository are in `test/perf/results/windows-lock-review-v024.json`.

## v0.2.4 lock-content fix · 2026-12-08

The median isolated lock cycle was 1.07 ms for stable claim content and 4.68 ms for varying content. The experiment did not isolate antivirus or code-signing effects.

The earlier small-file write and edit timings used different payloads and version arguments and cannot establish a release-to-release speedup.

## v0.2.3 release round · 2026-12-08

This release followed the v0.2.2 candidate review. Cold paged search improved in the recorded Windows test. The 32 KiB UTF-8 write still took longer than Node.

**Remaining performance gaps closed.**
- The cold `page={}` bypass scan was serial: 300 fresh 32 KiB GBK files measured **282 ms cold / 25 ms warm** because per-file real-time scanner latency is paid one file at a time. `search_page` now runs a parallel walk with per-worker buffers and a BTreeMap merge (cursor filtering stays exact): **282 -> 41 ms (6.9x), 2.1x faster than the Node reference (86 ms)**; the indexed cold page (52 ms) also beats Node. The `bypassIndex` schema description now documents the tradeoff (cold single page vs several pages) so clients can choose.
- Median 32 KiB UTF-8 write times were 9.36 and 8.30 ms. The release workflow supports signing. Its effect was not measured.

**Windows NTFS A/B/A/B (installed v0.2.2 vs 0.2.3, 300 x 32 KiB GBK, 30 samples):** read p50 1.49 -> 0.28 ms (5.3x), 4-file patch 64.79 -> 19.12 ms (3.4x), hot grep 0.51 -> 0.27 ms (1.9x), 16-way concurrent hot grep 3.44 -> 1.77 ms (1.9x), checked write 15.62 -> 12.59 ms (1.24x), checked edit 15.25 -> 12.24 ms (1.25x); 1 MiB GBK first read 152.58 -> 7.95 ms (19x), write 83.76 -> 18.09 ms, edit 78.11 -> 13.19 ms. Raw samples: `test/perf/results/windows-native-review-v022.json`. These timings include a durability flush.

**Gates run before tagging:** `cargo test --release` 13 + 8 passed; `PI_CHARSET_REQUIRE_RUST=1 npm run verify` 65 files / 671 tests + check-release (37 markdown, tarball); `node tools/candidate-gate.mjs` staged the real 0.2.3 tarball (0.65 MiB) with the 2.96 MiB native binary, verified both backend identities, and ran 105 differential tests against the staged package.

# Implementation and benchmark record

## Native correctness, host calls, and concurrency · 2026-12-08

The candidate closes five reproduced v0.2.2 defects: UTF-16 new-file round trips, equal-specificity override order, inherited rules in scoped searches, incremental ignore traversal, and mutation response field compatibility. Follow-up native hardening also adds O(1) single-pass CJK encode/round-trip lookup tables (including the single-byte `0x80` Euro sign fix in strict GBK validation), unified Windows `FileStamp` identity with post-write Gate-2 warm snapshot caching, stamp-validated zero-config sibling inference caching, single-handle Win32 open/verify and `FILE_ATTRIBUTE_TEMPORARY` + POSIX `FileDispositionInfoEx` lock release, parallel temp pre-staging across multi-file `apply_patch`, single-pass in-place JSON-RPC schema normalization/validation (`minItems`/`maxItems` and `1..16` `patterns[]` enforcement) with `OnceLock`-cached tool schemas, full single-root index budgeting with LRU root eviction, and warm indexed cursor pagination (`page`) with resilient ancestor policy tracking.

Windows x64 with Node 24.18.0. Compare the installed v0.2.2 Rust binary and the candidate with `node test/perf/native-review-v022.mjs <released-binary> <candidate-binary>`. The ABBA run used 30 timed samples per binary and workload on 300 synthetic 32 KiB GBK fixtures with separate read/write targets. Each mutation was checked against expected bytes. Timing includes JSON-RPC, request execution and response delivery. The four first-query samples were 214.98, 94.96, 90.56, and 124.65 ms in A/B/B/A run order. The repository contains the raw samples in `test/perf/results/windows-native-review-v022.json`.

| Workload | v0.2.2 p50 / p95 (ms) | Candidate p50 / p95 (ms) |
| --- | ---: | ---: |
| read | 1.49 / 1.90 | 0.28 / 0.54 |
| checkedWrite | 15.62 / 17.94 | 12.59 / 13.54 |
| unchangedWrite | 5.92 / 7.20 | 5.21 / 5.93 |
| checkedEdit | 15.25 / 16.50 | 12.24 / 12.83 |
| patch4 | 64.79 / 71.56 | 19.12 / 21.08 |
| hotGrep | 0.51 / 0.84 | 0.27 / 0.51 |
| hotGrep16 | 3.44 / 3.96 | 1.77 / 2.05 |

Across a balanced Windows NTFS size and paged-grep matrix (fixtures pre-read once before timing to warm the filesystem cache), the candidate also cuts 1 MiB GBK read/write/no-op latency by 4.6x–20.8x versus v0.2.2 and leads Node MCP (`dist/mcp/server.js`) across 1 MiB GBK and warm paged `charset_grep`. Median 32 KiB UTF-8 full writes took 9.36 ms in Rust and 8.30 ms in Node.

| Matrix workload (p50 ms) | v0.2.2 Rust | Candidate Rust | Node MCP |
| --- | ---: | ---: | ---: |
| 32 KiB UTF-8 `read1 / read2` | 0.91 / 0.45 | 0.71 / 0.46 | 4.94 / 1.83 |
| 32 KiB UTF-8 `write / noop / edit` | 12.15 / 5.45 / 12.12 | 9.36 / 4.70 / 8.50 | 8.30 / 7.43 / 9.05 |
| 32 KiB GBK `read1 / read2` | 10.21 / 0.71 | 5.41 / 0.55 | 2.55 / 0.92 |
| 32 KiB GBK `write / noop / edit` | 12.63 / 7.83 / 12.50 | 9.18 / 4.64 / 9.03 | 9.31 / 5.04 / 9.48 |
| 1 MiB GBK `read1 / read2` | 152.58 / 1.23 | 7.95 / 1.21 | 8.98 / 2.14 |
| 1 MiB GBK `write / noop / edit` | 83.76 / 219.82 / 78.11 | 18.09 / 10.59 / 13.19 | 28.54 / 21.11 / 18.39 |
| 300 x 32 KiB GBK `coldPage / warmPage` | n/a | 113.03 / 13.14 | 60.03 / 55.82 |

On Windows, real Codex and Claude Code sessions made MCP grep, read and edit calls on a synthetic GBK/CRLF source file. Codex also called the candidate for a two-page literal union, successfully edited the fixture, then sent a stale SHA-1 and observed rejection. Claude Code exposed `structuredContent` to the model, so both backends now also supply the displayed source and matches there. A real Pi 1.8.0 CLI with a scripted local model endpoint exercised native grep, read, edit and read-back in `test/pi-cli-end-to-end.test.ts`. Antigravity 1.5.26 listed the enabled registration and executed `charset_read` on the second real turn. Its headless permission check denied `charset_grep` before dispatch. No app permissions were changed.

### Acceptance criteria and remaining architecture

A host registration proves discovery. A tool event with a verified result proves host integration. Correct disk bytes and explicit stale-version rejection establish mutation safety. The review's reported counterexamples and host events warranted testing the latter two, alongside throughput as an independent measure.

| Term | What to verify here | Reference |
| --- | --- | --- |
| Structured tool result | Show the decoded text and typed metadata to the model through the actual host. | [MCP tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) |
| Conditional mutation | Require the read SHA-1 for the acceptance probe and return a conflict if the file changed. | [HTTP If-Match](https://www.rfc-editor.org/rfc/rfc9110.html#name-if-match) |
| Ignore traversal | Match full traversal and watcher reconciliation after ancestor rule changes. | [Git ignore](https://git-scm.com/docs/gitignore) |
| Single-flight loading | Coalesce concurrent builds per canonical root. | [Go singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) |
| Cursor pagination | Page by path and line while preserving complete access to matches. | [Stripe pagination](https://docs.stripe.com/api/pagination) |
| Cooperative cancellation | Check the cancellation signal at bounded work points during waiting and scanning. | [AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) |
| Phase profiling | Attribute write time to preparation, flush, replacement and read-back separately. | [Go diagnostics](https://go.dev/doc/diagnostics#profiling) |
| Compilation database | Verify that the selected build target resolves the active C definition. | [clangd compile commands](https://clangd.llvm.org/design/compile-commands) |

HTTP conditional requests supply the optimistic version check model. File identity and bytes also matter at rename. Duplicate-load suppression gives the shared index build model. Each workspace still has external file events and query-specific cancellation. Compiler tooling supplies target selection and active declarations. It requires accurate compile commands and an encoding-aware position mapping.

A local clangd prototype opened a UTF-8 view of one synthetic GBK file. Switching between two compilation databases selected lines 3 and 5 as the definition of the same call, and the SHA-1 on disk stayed unchanged. Production declaration-first search and C references remain open. A production implementation needs target selection, location mapping, and tests with real build metadata. Pi mutations also still use the TypeScript path. Acceptance for native migration needs shared read receipts and undo semantics, exercising failure after a write has been dispatched. Windows phase profiling, process-wide resource measurements, and the remaining Antigravity and Cursor checks are open.

## Patch planning and native tool compatibility · 2026-12-06

The comparison uses release commit `73bcc85` and the working tree on Windows with Node 24.18.0. Build both versions and run `node --expose-gc test/perf/patch-workloads.mjs` from the candidate. Set `CHARSET_DIST` to the other build's absolute dist directory for the baseline. Each timing includes planning and output assembly, with the resulting text checked against an independent expectation after the timer stops. Each of four fresh processes takes nine timed samples after warm-up, in baseline/candidate/candidate/baseline order. Raw samples are in `test/perf/results/windows-patch-workloads.json`.

| Workload | Baseline, two medians | Candidate, two medians |
| --- | ---: | ---: |
| Ordinary unanchored patch, 24,001 lines | 1.97 / 2.10 ms | 1.44 / 1.49 ms |
| Repeated prefix, 24,001 lines and 1,024 identical context lines before a unique final line | 266.76 / 261.37 ms | 1.42 / 1.42 ms |
| One million two-byte lines, retained JS heap per line index after forced GC | 74,433,677 / 74,433,757 B | 22,477 / 22,477 B |

The memory probe retains three indexes on the same source string. The figure excludes the source, transient allocations, file cache and host process. End-to-end writes also pay for file I/O, decoding, byte verification and host output.

**Why these changes work.** After consuming a source line, the KMP state is the length of the longest pattern prefix that is a suffix of the consumed lines. A mismatch follows the prefix table to a shorter valid suffix. A full match resumes at its longest proper suffix, so overlapping positions are counted. Each forward advance funds at most one later fallback, giving linear line comparisons per hunk. String comparisons still depend on line length. A checkpoint stores the start of every 256th line. Moving forward one LF at a time from that offset reconstructs every intermediate start. The last span ends at the source length, including when there is no final LF. `test/planner-properties.test.ts` checks the matcher against enumeration and checks span offsets against an independent tokenizer.

**Integration choice.** Use the existing Pi extension to keep native tool names and output shapes. Other hosts connect to one stdio server with seven tools. Use those tools for mixed-encoding content. Git, builds and filename lookup continue through their native commands. Native host writes made outside the server bypass its encoding checks. Prefer native search for known UTF-8 trees when a latency-sensitive regex needs to scan the entire tree. On a 200-file tree under Pi 1.8.0, a Chinese literal returned 20 UTF-8 hits from both tools. The GBK copy returned 20 correct hits through the extension and zero through native grep. A regex with zero UTF-8 hits took 191 ms through the extension and 57.9 ms natively in this sample.

**Regression evidence.** Each row names the oracle and the extent of verification. The historical acceptance matrix records additional host and release cases. [Acceptance matrix](ACCEPTANCE.md)

| Earlier repairs | Observable contract | Evidence |
| --- | --- | --- |
| Encoded writes, permissions, corrupt BOM, hard links (`83c38df`, `48bd4c1`, `439d38b`, `6c6f1a0`) | Rejection preserves the destination, its other link and the directory listing | Cross-product of names, EOLs and rejection states in `regressions.test.ts`, finite codec checks in `invariants.test.ts` |
| Search and edit acceptance, encoding families, canonical paths (`8f9e98e`, `803d5c5`, `ab27a68`, `57849f8`) | Preserve untouched bytes, count verified matches, resolve aliases to one observed file | `invariants.test.ts`, `classify.test.ts`, `cache-consistency.test.ts`, OS-backed cases in `undo.test.ts` |
| Stream boundaries, Pi parity, rollback (`c56e5a4`, `a22fedd`, `a9d611f`) | Chunk boundaries preserve decoded text, native schemas remain usable, stale versions fail before writing | Seeded stream and edit properties, `native-parity.test.ts`, `cross-process-and-faults.test.ts` |
| Standalone package and Codex setup (`4f92d30`, `2880644`, `73bcc85`) | Installed MCP starts without Pi peers, setup preserves user choices, framed messages survive arbitrary fragmentation | Real tarball gate, `setup-adapters.test.ts`, `mcp-framing.test.ts` |

**Counterexamples and limits.** A sample can favor Shift_JIS even when only the GB family round-trips the entire file. Candidate order is an input to cached classification. A byte-only cache budget can retain arbitrarily many empty entries. These cases now have regressions. An eight-bit line tag has only 256 values and cannot identify arbitrary file versions. Use the file version when coordinating writers. Multi-file preflight and per-file replacement do not provide crash-atomic transactions across files. Property tests, OS integration tests and dependency audits cover different failure classes. There is no measured satisfaction score or general proof of the absence of defects.

## First-principles performance, simplification, and formal invariants · 2026-12-05

Driven by four checks — make hot paths dramatically faster, cut dead/duplicated code, turn every fixed bug into a property test, and prove or refute implicit invariants:

- **Compiled zero-allocation DBCS round-trip DFA & encodability bitset (`src/encoding/fast-codec.ts`)**: Derived directly from `iconv-lite`'s `DBCSCodec` tables (falling back to `iconv-lite` on multi-codepoint sequences such as Big5-HKSCS combining marks and rare 4-byte non-GB18030 entries like GBK `U+E7C7`). Exhaustively verified against `iconv-lite` on all 231,168 1-byte and high-lead 2-byte sequences across all 7 CJK codecs and all 655,360 BMP code units (`test/invariants.test.ts`). Also replaces eager 12,000-call `COMMON_HAN` import work with a lazy 2-buffer decode (`src/encoding/common-scripts.ts`), switches `detectLineEndingKind` / `planEdits` to SIMD `indexOf`, and eliminates redundant full-file re-encodes/re-decodes in `loadSnapshot`, `prepareEditOutput`, `encodeForWrite`, and `verifyWritten`.
- **O(changed) windowed edit diff (`src/edit/tool.ts`)**: For files over 16 KiB, `buildWindowedEditDiff` locates line-aligned windows around `plan.ranges` in one zero-copy `indexOf("\n")` scan (O(1) ring-buffer memory) and runs `generateDiffString` + `generateUnifiedPatch` only on the changed windows. Verified byte-for-byte identical against full-file host diff/patch on 200 seeded random multi-edit plans (`test/invariants.test.ts`).
- **Zero-re-read + ConHost-free Windows `grep` (`src/grep.ts`)**: Uses ripgrep's own decoded line text when `context=0` and the pass matches the file's classified family, passes `--no-config`, removes `windowsHide: true` (matching Pi's built-in grep; on Windows `CREATE_NO_WINDOW` added ~15 ms of ConHost setup to every `rg` child), and fixes the `stop` AbortSignal listener leak.
- **Counterexamples found & fixed**:
  1. `incompleteUtf8Tail` (`src/encoding/stream-transcode.ts`) previously accepted invalid UTF-8 lead bytes `0xC0`, `0xC1`, `0xF5..0xFF` and invalid second bytes (`0xE0 0x80`, `0xED 0xA0`), misclassifying GBK streams cut on `0xC0` (`来`/`老`/`类`) as truncated UTF-8; also mid-stream `sampleBytes` cuts inside a multi-byte CJK character turned valid CJK streams into `unknown`. Both fixed and exhaustively proved against RFC 3629.
  2. `inferFromSiblings` (`src/config.ts`) previously concatenated raw 4 KB prefixes across siblings, losing signal after >4 KB ASCII headers and splicing split multi-byte tails across files; replaced with per-buffer non-ASCII slicing (`decideFamilyFromBuffers`).
  3. Removed dead `bomBytes` in `src/resolve.ts` and deduplicated config parsing, adaptive rule synthesis, write-plan rejection literals, symlink errors, and binary DataView reads across `src/config.ts`, `src/resolve.ts`, `src/operations.ts`, `src/encoding/classify.ts`, and `src/encoding/mime.ts`.

| Measured workload (Windows 11, Node 24.18.0, Pi 1.4.0) | Before | After | Speed-up / Result |
| --- | ---: | ---: | --- |
| 10 MiB UTF-8 edit total / `diff` phase (5 edits) | 415 / ~357 ms | **67.6 / 6.7 ms** | **6.1× total / ~53× diff** |
| 10 MiB GBK edit total / `encode` / `diff` (5 edits, ICU decode + raw splice) | 879 / ~100 / 409 ms | **132.8 / 23.6 / 9.9 ms** | **6.6× total / ~41× diff** |
| 10 MiB GB18030 edit total / `encode` (4-byte astral on every line, raw splice) | 808 / ~123 ms | **184.2 / 32.4 ms** | **4.4× total / 3.8× encode** |
| 1 MiB UTF-8 / GBK / GB18030 / UTF-16LE edit total (5 edits) | 45–96 ms | **13.1 / 18.5 / 23.1 / 13.9 ms** | **3.5–5.0× faster** (`encode`: **0.2–1.7 ms**, `diff`: **0.6–0.8 ms**) |
| 1 MiB GBK `read` / verified `write` (`io-latency`) | 25 / 100 ms | **9–12 / 29–42 ms** | **~2.5× / ~3× faster** |
| Zero-config read: 408 KB GBK / ASCII w/ 16 GBK siblings (cold) | 8.0 / 28.0 ms | **5.7 / 13.7 ms** | **1.4× / 2.0× faster** |
| 7 MB GBK file deep hit, context 5 (cold classifier) | 100 ms | **48.5 ms** | **2.1× faster** |
| `grep` UTF-8 tree: ASCII literal / Chinese + context=1 | 37.9 / 33.6 ms | **17.0 / 17.0 ms** | **Ties native Pi grep (16.7 / 16.7 ms)** |
| `grep` GBK tree: Chinese literal / Chinese + context=1 | 34.2 / 35.1 ms | **19.7 / 19.2 ms** | **3.2× faster than native (63 / 59.8 ms, 0 hits)** |

- **Commercial 4-mode editing & OMP/Aider/Codex ergonomics (`src/edit/hashline.ts`, `src/edit/patch.ts`, `src/edit/apply-patch.ts`, `src/edit/tool.ts`, `src/grep.ts`)**: Unified Search/Replace, Hashline (`read`/`grep` `<line>:<2-hex>|` tags, `#`/`L` dialects, safe echoed-prefix absorption, ±25-line shift-hint `HASH_MISMATCH` recovery with deduplicated surrounding context, `NOOP_LOOP` guard), Apply Patch (Codex `*** Begin Patch` / `*** Begin Patch ***`, Aider single & multi-file `SEARCH/REPLACE` blocks, and Git unified diff with all-or-nothing pre-flight validation and deadlock-free sorted multi-path locking), and Whole File into one immutable `PlannedText` IR. Verified by `test/edit-modes.test.ts` and `test/invariants.test.ts` (393k `fastEncodeDbcs`, 98k ICU `fastDecodeDbcs`, and `spliceEditedBytes` proofs).
- **Atomic batch `/charset-undo`, unified cache evidence, async hot paths & multi-line `read(outline=true)` (`src/journal.ts`, `src/encoding/file-stamp.ts`, `src/read-view.ts`, `src/config.ts`, `src/grep.ts`, `src/operations.ts`, `src/shell.ts`, `src/index.ts`)**: Grouped all operations of a multi-file `apply_patch` under one `batchId` so `/charset-undo` (or `/charset-undo b<id>`) pre-validates every file under sorted path locks and reverts the entire batch atomically (restoring move sources before deleting destinations, guarding against external edits and out-of-order writes, and evicting expired batches as atomic units under the 32 MiB cap). Unified all four caches (`classify`, `config`, `siblingInference`, `grep` `LineSource`) on `FileStamp` (`dev`/`ino`/`size`/`mtimeMs`/`ctimeMs`) with one shared `invalidatePathCaches` hook across `write`/`edit`/`apply_patch`/`undo`, moved sibling inference, ripgrep discovery, config lookups in `read`/`/charset-status`, and Windows `chcp` detection onto non-blocking async paths, and reused cold-miss `raw` bytes inside `grep` so each cold hit file is read once. Upgraded `read(outline=true)` with multi-line signature lookahead, block-comment/nested-comment/Python-docstring/Markdown-fence immunity, and broad language coverage while keeping linear O(N) runtime and exact `<line>:<2-hex>|` anchors (`test/undo.test.ts`, `test/token-engine.test.ts`, `test/cache-consistency.test.ts`).

**Fourth hosted run** ([47495906387](https://github.com/ethan-blue/pi-charset/actions/runs/47495906387) at `277203f`, concurrent passes; `hosted-<os>-bench-round4.json`). Regex over the 2,048-file tree 39 → 16 ms on Ubuntu and 266 → 123 ms on hosted Windows; the limit-one query 10 → 8 ms on Ubuntu and 81 → 123 ms on Windows, where the two stopped passes now cost their spawn and teardown. Identifier search 6.7 / 47 ms, cold 60-file literal search 288 / 318 ms.

## Native tools versus pi-charset, side by side · 2026-12-05

`test/perf/grep-native-vs-charset.test.ts` runs Pi's native `grep` and the encoding-aware `grep` on two identical 200-file trees, one UTF-8 and one GBK, with the same four queries; `test/perf/results/windows-native-vs-charset.json` holds every row. Making the encoding passes concurrent is the change measured here: they are independent ripgrep scans, so a query now waits for the slowest pass instead of the sum, and the first pass to fill the limit stops the others.

| Query, warm median ms | Tree | Native | Charset, sequential passes | Charset, concurrent passes | Native result | Charset result |
| --- | --- | ---: | ---: | ---: | --- | --- |
| ASCII identifier, literal, limit 20 | UTF-8 | 17.6 | 38.2 | 37.9 | 20 hits | 20 hits |
| Chinese literal, limit 20 | UTF-8 | 15.8 | 31.4 | 31.4 | 20 hits | 20 hits |
| Han-class regex, limit 20 | UTF-8 | 58.5 | 148.8 | 92.7 | 0 hits | 0 hits |
| Chinese literal, context 1, limit 5 | UTF-8 | 16.7 | 33.6 | 33.6 | 5 blocks | 5 blocks |
| ASCII identifier, literal, limit 20 | GBK | 26.7 | 53.0 | 48.8 | 20 hits, **120 U+FFFD** | 20 hits, no U+FFFD |
| Chinese literal, limit 20 | GBK | 62.0 | 108.9 | 34.2 | **No matches found** | 20 hits |
| Han-class regex, limit 20 | GBK | 63.5 | 153.1 | 97.5 | 0 hits | 0 hits |
| Chinese literal, context 1, limit 5 | GBK | 59.2 | 105.9 | 35.1 | **No matches found** | 5 blocks |

On a UTF-8 tree both tools return the same lines and the extension costs 15–35 ms more per query for classification and line access, which is below what a person notices. On a GBK tree the native tool is unusable for Chinese, and for ASCII identifiers it returns every Chinese comment as U+FFFD; the extension is correct and, with concurrent passes, faster than the native tool's failed query. The remaining UTF-8-tree gap is the Han-class regex, where the extension always pays for a GB18030 pass that a pure UTF-8 tree never needs: 93 ms against 58 ms on 200 files.

## Reliability round · 2026-12-05

Prompted by one standard — a single wrong write is unacceptable — and by Aider's way of making edits safe through git rather than through more machinery ([DESIGN-REVIEW.md](DESIGN-REVIEW.md), section 4).

**The write that could go wrong silently.** A probe over the five CJK families showed that the candidate order, not the bytes, was deciding the family: a Big5 file, a Shift_JIS file and an EUC-KR file were all classified GBK in zero-config mode and displayed as mojibake (`琌代刚祘`, `偙傟偼僥僗僩`, `捞巴篮 抛胶飘`), because their bytes also round-trip under GBK. Every gate stayed silent: the untouched bytes are preserved, so only the new text would have been encoded as GBK into a Big5, Japanese or Korean file, mixing encodings. The classifier now scores each round-tripping family by decoding an 8 KB sample from the first non-ASCII byte: common and frequent Han characters for the Chinese families (derived at load time from GB2312 Level 1 and the Big5 common rows, plus hand-written top-frequency lists), kana plus common Japanese kanji for Japanese, and frequency-skewed Hangul for Korean, with minimum evidence counts for the script bonuses. A margin below 0.15 marks the bytes `crossFamilyAmbiguous`: `read` shows the best guess with a warning, and `write`/`edit` refuse non-ASCII content with `AMBIGUOUS_ENCODING`; ASCII replacements stay allowed; a declared `encoding` overrides. Sibling inference uses the same decision, so a Big5 tree writes new files as Big5. Seventeen probe cases, including the same sentence in GBK and Big5, Hong Kong Cantonese in both scripts, three-syllable Korean and GBK containing kana, all resolve correctly (`test/family.test.ts`). Cost: 0.2–0.5 ms per classification for five 8 KB sample decodes, which shows only in the cold classifier search (+30 ms over 60 hit files) and leaves the read path unchanged.

**Undo, the Aider way.** Every verified `write` and `edit` records the bytes it replaced in a bounded session journal. `/charset-undo` restores the most recent entry, or the one named by `list`, a sequence number or a path; it removes a file the extension created, and refuses when the file changed or disappeared after the write, mirroring Aider's dirty, missing-in-parent and pushed checks. The restored bytes become the session's observed version so the next edit is not stale. `autoCommit: true` adds Aider's commit step: `git add` the file, `git commit -m … -- <file>`, so other staged work stays staged; a failed commit is a note, never a write failure. Both are covered in `test/undo.test.ts`; the command is registered alongside the other three.

## Audit and optimization round · 2026-12-05

A full pass over the source after `d2da356`, driven by five questions: raise performance, remove unused code, find edge cases, re-examine the design, polish. The design-level conclusions are in [DESIGN-REVIEW.md](DESIGN-REVIEW.md); this section records what changed and what the measurements say.

**Where the time was going.** The classifier computed the exhaustive seven-candidate list for every consumer, although only `/charset-init` reads it, and the same bytes were classified a second time under the inferred rule. The sibling scan that infers the encoding for ASCII and new files ran uncached on every such read or write. A pure-ASCII hit line in `grep` was classified and read although ASCII is identical in every supported encoding.

| Change | Before | After |
| --- | ---: | ---: |
| Read legacy GBK file (408 KB), zero-config, cold caches | 36 ms | 8 ms |
| Read ASCII file in a directory with 16 GBK siblings, cold caches | 89 ms | 28 ms |
| Same read again, directory cache hit | 93 ms every time | 1.9 ms |
| Read plus one edit on the legacy file, cold caches | 125 ms | 36 ms |
| Identifier search, ASCII hit lines in 60 GBK files, cold classifier | 293 ms | 44 ms (ripgrep's own scan) |

Mechanism: `classifyBuffer` gained `candidateOrder` and a WeakMap verdict memo; `inferAdaptiveRule` classifies narrowest-first with an early stop and records its verdict for the read and write plans to reuse; `inferFromSiblings` tests one candidate at a time across all legacy siblings, narrowest first, which yields the same common encoding as the exhaustive list, and is cached per directory behind a size-and-mtime signature of the selected siblings. `grep` trusts an ASCII-only line from ripgrep without touching the file. Raw samples: `test/perf/results/windows-read-zero-config.json` and the `round2` block of `windows-grep-hits.json`; reproduce with `CHARSET_READ_TIMINGS` / `CHARSET_HITS_TIMINGS`.

**Bugs the audit found.** In zero-config mode the second classification under the rule's UTF-8 preference relabelled undecodable bytes as `config/undecidable`, so (a) the UNKNOWN notice never appeared on read and (b) `write` overwrote them as UTF-8 although Gate 3 promises a refusal. Reusing the first verdict fixes both; `test/zero-config.test.ts` now covers the notice, the edit refusal and the write refusal. Also fixed: the hard-link refusal on `write` is reported before the replacement instead of wrapped in a generic write failure, and a file named `..notes` no longer loses its relative path in grep output.

**Behaviour change.** A hit on a pure-ASCII line is now shown even when the file's encoding cannot be determined, because the line is exact regardless; non-ASCII lines in such files stay hidden and `context` falls back to the match line alone. Binary files are unaffected because ripgrep emits no matches for them.

**Removed.** `verdictForBuffer` (also lacked the cache's limited-entry rule), `planBomBytes`, `detectLineEnding`, `detectLineEndingFromText`, `buildEncodingGroups`, `globDirPrefix`. `sysnote.ts` now traverses asynchronously instead of blocking the host loop at session start.

## Candidate acceptance · 2026-12-03

The baseline is `bed85e5` (v0.1.4). The implementation starts at local commit `202fc73` (v0.1.5-rc.1), and the acceptance fixes are committed as `8f9e98e`.

| Task | Evidence |
| --- | --- |
| T01 host and contract | Lockfile host and baseline are pinned. The compatibility suite asserts the active Pi version and loads the registered extension. |
| T02–T03 planning and preview | The shared planner resolves unique non-overlapping ranges in the original snapshot. Preview and execution tests cover stale plans and changing arguments. |
| T04–T06 observation, commit and diagnostics | Session baselines, identity checks and the atomic replacement path have conflict and fault-injection tests. Added byte-level rejection tests for edits that would classify as binary, and a budget check for JSON-escaped diagnostic excerpts. The edit contract documents recovery codes. |
| T07 correctness and integration | Windows 11 / Node 24.18.0 passed `npm run verify` on Pi 0.84.0, 1.4.0, 1.7.0 and 1.8.0 (the global install); 354 passing and six skipped per host at `ab27a68`. The native sharing-lock test ran. Skips were two POSIX cases and four opt-in benchmarks. [Hosted CI](https://github.com/ethan-blue/pi-charset/actions/runs/47492178717) on `ab27a68` passed all seven jobs: `ubuntu-latest` with 354 passing and six skipped per job on Node 22 and 24 across Pi 0.84.0, 1.4.0 and 1.7.0, executing the POSIX mode and symlink cases; `windows-latest` with 354 passing and six skipped per job on Node 22 and 24 across Pi 1.4.0 and 1.7.0. Added grep checks for both UTF-16 BOM byte orders and line numbering with bare CR. |
| T08 performance and packaging | Relative links are checked against the pack list. An actual tarball installed offline in a clean directory exposed all three charset commands through Pi 1.4.0 RPC. Mock GitHub CLI runs exercised the stable and prerelease flags on both create and edit paths. The paired model-task evaluation is recorded in [MODEL-EVAL.md](MODEL-EVAL.md). |

The paired model-task evaluation ran 720 headless Pi sessions on a real Chinese contest codebase whose tree mixes GBK and UTF-8 ([MODEL-EVAL.md](MODEL-EVAL.md)): 360 with `glm-5.3-flash` across three corpus variants, and 360 follow-ups on thinking level, `glm-5.4` and a configured `.pi-charset.json`. In the main 360 the native arm passed 87 of 180 runs and silently corrupted 81 files; pi-charset passed 180 of 180 with 65% fewer tokens, no measurable overhead on UTF-8 files, and no collateral change. The follow-ups reproduce the same split at every setting. The owner's own production corpus was not exercised; the contest corpus stands in for it. The candidate has no remote release tag and the owner has decided not to publish it. Raw byte splicing, Hashline, patch input and multi-file transactions remain outside this candidate's scope.

### Repeatable edit timing

The same byte-checked benchmark ran against v0.1.4 and the candidate in baseline, candidate, candidate, baseline order on Windows 11 with Node 24.18.0, Pi 1.4.0 and local NTFS fixtures. Each of the 36 cases had 60 warm samples per version and separate first observations with uncontrolled OS cache. Across the first sweep, 35 cases met the historical +20% p95 budget. UTF-16LE at 10 KiB with 20 edits measured 12.15 ms before and 14.61 ms after (+20.28%). A focused repeat with 240 warm samples per version measured 11.00 and 12.19 ms (+10.81%). Keep the checks and record both observations.

The repository file `test/perf/results/windows-edit-acceptance.json` preserves all four runs, the focused repeat and 12 candidate phase profiles. At 1 MiB with five edits, diff generation had the largest median phase in all four tested codecs. The phase probe includes snapshot I/O in decode and validation in commit. It does not isolate CPU cost from OS I/O. Use the [benchmark command](EDIT-ENGINE.md#verify-a-candidate) with `CHARSET_BENCH_RUNS=32` for each full run. The focused repeat uses `CHARSET_BENCH_FILTER=^UTF-16LE:10:20$` and `CHARSET_BENCH_RUNS=122`.

For the baseline runs, extract `git archive bed85e5` to a scratch directory, use the same installed lockfile dependencies as the candidate, and copy only `test/perf/edit-engine.bench.test.ts` into the baseline. The harness imports each checkout's own registered tool.

### Search per-hit access

A search used to decode every file with a hit in full and to classify it with the exhaustive candidate list that only `/charset-init` needs. On Windows 11 with Node 24.18.0, the first search over 60 GBK files of 236 KB took 985 ms, of which ripgrep accounted for 51 ms and classification for about 750 ms (seven candidate round-trips per file). Two changes: hit files are now classified with `exhaustive: false`, which stops at the first lossless candidate, and lines come from a per-file reader that decodes only the requested line range for files over 64 KB, switching to one whole-file decode after 64 requests so dense context output does not regress. `runRgPass` also carries only the partial last line of each chunk instead of re-slicing the accumulated buffer. The unused `buildEncodingGroups` and `globDirPrefix` helpers were removed.

| Workload (median ms) | Before `05675c0` | After | Speed-up |
| --- | ---: | ---: | ---: |
| 60 files, literal, context 0, cold classifier | 985 | 271 | 3.6× |
| 60 files, regex, context 3, cold classifier | 885 | 272 | 3.3× |
| 60 files, literal, context 0, warm classifier | 249 | 104 | 2.4× |
| 60 files, regex, context 0, warm classifier | 193 | 122 | 1.6× |
| 7 MB file, one deep hit, context 5 | 146 | 100 | 1.5× |
| Dense probe: 3 files × 96 hits, limit 289, context 64 | 48.5 | 49.7 | — |

The remaining cold cost is one decode-and-encode round-trip per hit file, which is the price of the exact round-trip guarantee that `read` and `edit` rely on. Output is byte-identical: the dense, Chinese-path, bare-CR and UTF-16 BOM regressions are unchanged. Raw samples: `test/perf/results/windows-grep-hits.json`; reproduce with `CHARSET_HITS_TIMINGS=<json path>` and `npx --no-install vitest run test/perf/grep-hits.test.ts`.

### 10 MiB stress diagnostic

The plan lists 10 MiB as a diagnostic, not a target. With `CHARSET_BENCH_SIZES=10240` on Windows 11 / Node 24.18.0 / Pi 1.4.0, every cell was byte-exact with zero failures: UTF-8 p50 415 ms (1 edit) and 461 ms (20 edits), GBK 879 / 903 ms, GB18030 808 / 849 ms, UTF-16LE 266 / 284 ms. The phase probe attributes the superlinear growth to the host's `generateDiffString`, which runs a Myers diff over the whole file before pi-charset truncates the display: at 10 MiB it takes 357–409 ms in the legacy codecs against 15–34 ms at 1 MiB, and the native host `edit` pays the same cost. pi-charset's own decode and encode phases grow about 12× per 10× size (`test/perf/results/windows-stress-10mib.json`). Windowing the diff around the planned ranges is the remaining avenue for very large files; it was not needed to meet the 1 MiB budget.

### Write path consistency

`atomicReplace` now refuses a destination with more than one hard link, as the edit path already did through `assertEditableFile`. A temp-file rename would have given the written path a fresh inode and silently left the other names on the old content. Both `write` and `edit` reject it with a reason and leave every name intact; `test/regressions.test.ts` covers `write` on both platforms.

### Hosted timing runs

`.github/workflows/bench.yml` runs every timing probe on `ubuntu-latest` and `windows-latest` on demand (`workflow_dispatch`, with `os`, `filter` and `runs` inputs). Run 47376712153 on `6c6f1a0` used 4-vCPU runners with Node 24.22.3 and ripgrep 15.1.0 / 16.0.0. The 36-scenario edit benchmark followed the baseline/candidate/candidate/baseline order against `bed85e5` with 32 runs per cell (60 warm samples per side). Runner timing is a cross-check of the local Windows numbers, not a latency guarantee.

| 1 MiB p50 ms, before → after | Ubuntu | Hosted Windows |
| --- | ---: | ---: |
| UTF-8, 1 / 5 / 20 edits | 53→42, 80→42, 176→45 | 78→64, 100→65, 193→69 |
| GBK, 1 / 5 / 20 edits | 132→68, 153→70, 260→77 | 166→92, 176→93, 276→97 |
| GB18030, 1 / 5 / 20 edits | 145→71, 162→72, 271→75 | 174→95, 182→96, 276→98 |
| UTF-16LE, 1 / 5 / 20 edits | 39→22, 52→23, 108→27 | 61→43, 73→47, 128→47 |

Both runners: zero failures on both sides, 34 of 36 cells within the +20% p95 budget, peak RSS equal or lower (Ubuntu 568→540 MiB, Windows 499→473 MiB for the second run of each side). The two cells over budget were 10 KiB operations whose medians improved. A focused retest (run 47379722842, 122 runs per cell, 240 warm samples per side) brought all three Windows cells inside the budget (+8.0%, −38.7%, −25.9%). On Ubuntu the medians stayed equal or better (UTF-8 1.98 vs 2.04 ms, GBK 2.40 vs 2.99, GB18030 2.23 vs 3.14) while two p95 tails remained 1.4 ms and 2.9 ms higher on operations of 2–3 ms; the stage probe shows commit-phase spikes of 40–50 ms landing on both sides of the shared disk, and the candidate issues a few more `lstat`/`fstat` calls per edit for the snapshot and guard. Both runs are kept: `test/perf/results/hosted-<os>-bench.json` and `hosted-<os>-retest.json`.

Search probes on the same run. Ubuntu: first search over the 60-file GBK set 207–210 ms against 44–54 ms warm (the cold classification cost is 4–5× on Linux too), deep hit in a 7 MB file 141 ms, dense context 5–25 ms, wrong-pass regex 35 ms first / 17 ms warm, 2,048-file tree literal 14 / 12 ms and regex 35 / 36 ms, repository samples grep 17.5 / 5.7 ms, read 3.6 ms, edit 6.1 ms. Hosted Windows: 262–300 ms cold against 99–140 ms warm, deep hit 170 ms, dense 45–74 ms, tree literal 74 / 73 ms, regex 225 / 218 ms. Linux is the fast regression environment the plan named; the Windows numbers track the local Altior figures within runner noise.

**Second hosted run** ([47458909915](https://github.com/ethan-blue/pi-charset/actions/runs/47458909915) at `aa5c30b`, after the audit round; raw samples in `test/perf/results/hosted-<os>-bench-round2.json`). The edit benchmark now shows 0 of 36 cells over the +20% p95 budget on both runners, with zero failures: the verdict reuse in the snapshot removed the extra candidate round-trips that produced the earlier 10 KiB tails. GBK at 1 MiB with 20 edits: 308 → 91 ms on Ubuntu, 344 → 115 ms on hosted Windows. Read probe on Ubuntu: legacy file 12.9 ms cold, ASCII among 16 GBK siblings 28.9 ms cold and 0.75 ms with the directory cache, read plus one edit 52 ms; hosted Windows 14.8 / 38.3 / 1.8 / 60 ms. Identifier search over the 60 GBK files, cold classifier: 11 ms on Ubuntu and 58 ms on Windows, which is ripgrep's scan. The limit-one regex query over the 2,048-file tree runs one rg child: 10 ms on Ubuntu and 81 ms on Windows, against roughly 380–400 ms with three children in the first run.

**Third hosted run** ([47492422939](https://github.com/ethan-blue/pi-charset/actions/runs/47492422939) at `ab27a68`, after the reliability round; `hosted-<os>-bench-round3.json`). The family decision adds five 8 KB sample decodes per hit file and nothing to the edit path: GBK at 1 MiB with 20 edits 244 → 74 ms on Ubuntu and 271 → 97 ms on hosted Windows, 0 of 36 cells over budget on Ubuntu and 1 on Windows (`GB18030:100:1` +25%, a cell that was −26% in the focused retest of round 1). Read probe cold 11 ms with the directory cache at 0.3 / 1.4 ms; identifier search 7 ms on Ubuntu and 46 ms on Windows; cold 60-file literal search 246 / 318 ms against 258 / 358 ms in round 2, so the extra decodes are inside runner noise.

## Dense grep handoff · 2026-12-02

The registered grep test generates three Chinese-named C files, 96 adjacent matching lines each, CRLF with no final newline, in UTF-8, GBK and GB18030. Six (limit, context) pairs cover (1,1), (95,0), (96,1), (97,2), (289,0), (289,64). It compares the complete tool response and truncation metadata against independently rendered blocks, including overlapping context, paths, order and line numbers. The existing byte-split regression remains in the suite.

At context 64, 288 hits expanded to 867,795 UTF-8 bytes and the host returned 51,171 bytes of that text. The formatter now joins at most the 51,200-byte budget plus the first overflowing record, and continues counting the full output for metadata. This bounds the joined text. Peak process memory was not measured.

`test/perf/results/windows-dense-search.json` contains two baseline runs (a1/a2) and two modified runs (b1/b2), six sweeps each on Pi 1.4.0. Sample zero is the first sweep in a fresh test process with uncontrolled OS cache. The first high-context observations were 52.51/51.79 ms before and 53.93/52.34 after. For the five warm sweeps, per-run median total time was 47.28/47.98 ms before and 52.29/51.27 after. Child lifetime was 33.71/34.83 → 34.70/34.83 ms, stdout callbacks 9.80/9.58 → 10.27/10.08 ms and post-close work 8.88/9.74 → 10.88/11.13 ms. Child and callback spans overlap. With context zero, modified total was 45.13/43.25 ms and post-close 3.91/4.06 ms. High-context warm runs made five fixture reads over three files. Read time includes I/O; probing and decoding were not separately timed.

Run from the repository root to regenerate the fixture and timings:

```powershell
$env:CHARSET_DENSE_TIMINGS = Join-Path $env:TEMP 'dense-search.json'
npx --no-install vitest run test/host-integration.test.ts -t "checks dense grep"
Remove-Item Env:CHARSET_DENSE_TIMINGS
```

Windows verify passed on Pi 0.84.0, 1.4.0 and 1.7.0 with 318 passed and six skipped per host. The final joined-string size assertion also passed in the working copy. Future performance work should profile byte counting after overflow if representative workloads show a latency issue, retaining exact metadata. Production samples and paid model comparisons remain pending authorization.

## Local handoff · 2026-12-02

Start with [the historical design](EDITING-PLAN.md), then read the measured results below. The final 0.1.5-rc.1 working-tree source passed the full Windows gate on Pi 0.84.0, 1.4.0 and 1.7.0 separately. Each host passed type checking, 316 tests (six skipped), and package verification covering 25 Markdown files. The suite checks the installed host version against PI_HOST_VERSION. Timings below were measured on Pi 1.4.0.

The registered grep UTF-8 boundary regression feeds real rg JSON stdout to the existing stream decoder one byte at a time, including every byte of the Chinese filename and line text. It requires the exact output `控制.c:2: 控制 NEEDLE`. Run `npx --no-install vitest run test/host-integration.test.ts -t "keeps Chinese grep"`. This test-only follow-up passed on Windows Pi 1.4.0 (317 passed, six skipped); the three-host counts above precede this additional assertion.

1. Run `git status --short --branch` and `git diff --check`. Include any new implementation and test files when copying a working-tree candidate.
2. For correctness, run `npm run verify`. To reproduce the host matrix on Altior with its populated npm cache, run the PowerShell block below from the repository root. It installs only inside a fresh local temporary copy.
3. For search timings, use the workload-specific commands below. The tests synthesize their own fixtures. Raw millisecond samples for eight runs are in `test/perf/results/windows-search.json`: lookup is the 256-file workload, tree is the 2,048-file lifecycle comparison (a = before, b = after), and content is the paired rg replay. In each series the first element is the first observation.
4. Ordinary literal search, filename lookup, verified result limits, child termination and the low-hit multi-pass regex investigation are closed. Reopen only on a reproducible correctness failure or representative high-hit/context-heavy measurements showing substantial extension-side work. Production samples and paid model comparisons remain outstanding.

```powershell
$root = (Get-Location).Path
$copy = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ("pi-charset-" + [guid]::NewGuid()))
git ls-files --cached --others --exclude-standard -- . ':(exclude).alma-snapshots/**' | ForEach-Object {
    if (Test-Path -LiteralPath $_ -PathType Leaf) {
        $target = Join-Path $copy.FullName $_
        [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target)) | Out-Null
        [IO.File]::Copy((Join-Path $root $_), $target)
    }
}
Push-Location $copy.FullName
$priorHost = $env:PI_HOST_VERSION
try {
    npm ci --offline --no-audit --no-fund
    if ($LASTEXITCODE) { throw "npm ci failed" }
    foreach ($v in '1.4.0','0.84.0','1.7.0') {
        if ($v -ne '1.4.0') {
            npm install --offline --no-audit --no-fund --no-save --package-lock=false "@earendil-works/pi-ai@$v" "@earendil-works/pi-tui@$v" "@earendil-works/pi-coding-agent@$v"
            if ($LASTEXITCODE) { throw "install failed for $v" }
        }
        $env:PI_HOST_VERSION = $v
        npm run verify
        if ($LASTEXITCODE) { throw "verify failed for $v" }
    }
} finally {
    $env:PI_HOST_VERSION = $priorHost
    Pop-Location
}
```

## Editing engine

Candidate 0.1.5-rc.1 passed local Windows verification with Pi 0.84.0, 1.4.0 and 1.7.0, each with 312 passing and four skipped tests before the grep change. Native sharing-lock and synthetic GBK/CRLF cases passed. Offline Pi 1.7.0 loaded the extension from the working tree. All 36 edit scenarios met the +20% p95 budget in a baseline/candidate/candidate/baseline comparison (60 warm samples per version per scenario). The largest increase was 12.27 to 12.97 ms. Production samples and paid model comparisons remain pending.

After the grep change, the working tree passed type checking, 313 tests (four skipped), and the release check covering 25 Markdown files and package contents.

## Search

Pi registers `grep` through `createEncodingGrepDefinition`. It discovers ripgrep, applies configured encoding passes, validates each hit against the classified file, and formats context and limits. An unavailable ripgrep or search path delegates to Pi's built-in grep. File-name lookup uses the host's existing tools.

The measured change concerns regex hits from a mismatched decoding pass. They are always rejected. Checking regex mode before loading source lines eliminates an entire file read, decode and split on the first such hit per file. Literal verification, file classification and subsequent encoding passes still run as before.

| Windows run | First query (ms) | Warm p50 (ms) | Warm p95 (ms) | Warm min–max (ms) |
| --- | ---: | ---: | ---: | ---: |
| Before | 425.9 | 364.5 | 378.5 | 351.7–378.5 |
| After | 116.5 | 81.1 | 96.8 | 76.4–96.8 |
| After, repeat | 120.0 | 82.1 | 99.6 | 77.9–99.6 |

Node 24.18.0, one machine. Each process generated 32 UTF-8 files of 90,000 CRLF filler lines plus one marker, and one GBK file with a real hit. The query deliberately produces wrong-pass hits in UTF-8 files. The first query clears extension caches; OS disk caches are uncontrolled. Each row includes 15 subsequent queries. Nearest-rank p95 is the maximum with this sample size. Timing covers the registered tool's execute method, including rg startup and output formatting. Ordinary single-pass and filename-search workloads were not timed.

To reproduce, set `CHARSET_GREP_TIMINGS` to a fresh output JSON path and run `npx --no-install vitest run test/perf/grep-mismatched-pass.test.ts`. Element zero is the first query. Remaining elements are warm timings in milliseconds. Without the variable, the test uses a small fixture and checks exact context, line numbers, the match limit and GBK bytes.

<details>
<summary>Raw query timings (ms)</summary>

```json
{"before":[425.88,378.46,376.62,358.51,355.17,370.2,363.7,359.76,356.72,369.15,364.53,378.37,351.67,353.49,371.49,365.76],"after":[116.5,79.98,78.58,76.8,76.35,79.04,79.75,81.77,78.98,81.6,96.76,81.06,85.32,88.16,91.26,89.57],"after2":[119.98,80.68,99.58,78.74,80.4,82.14,77.87,80.14,80.26,82.44,82.08,84.92,87.99,99.02,87.07,81.64]}
```

</details>

## Search limits and ordinary lookups

In a GBK fixture, the second byte of 丂 (81 40 hex) resembles an ASCII @. Two such lines preceded real @ characters on lines 3 and 4. The old registered grep returned no match at limit 1. The fixed path validates and deduplicates streamed hits before counting them, stops rg at the accepted limit, and retains decoded lines for at most one file at a time. Regression checks cover limits 1 and 2, CRLF context, bytes, and sorted distinct results across GBK, UTF-8 and ASCII. Windows Pi 1.4.0 verification passed with 314 tests and five skipped; the optional timing test also passed separately.

On the same Windows host, 256 synthetic CRLF files (half GBK and half UTF-8) contained one ASCII literal hit and one matching filename. Each of two runs issued one first query and 20 warm queries per tool, alternating extension grep and Pi find. The tools returned the expected path and grep line 2 on every call. The OS filesystem cache was uncontrolled. First-call costs include tool discovery as applicable. Warm quantiles use nearest rank.

| Tool | First calls (ms) | Warm p50 (ms) | Warm p95 (ms) |
| --- | --- | --- | --- |
| Extension grep, literal NEEDLE | 88.4 / 93.9 | 86.6 / 88.0 | 97.1 / 108.8 |
| Pi find, needle-*.c | 189.4 / 28.1 | 24.6 / 24.0 | 28.6 / 27.3 |

```powershell
$env:CHARSET_LOOKUP_TIMINGS = Join-Path $env:TEMP "pi-charset-lookup.json"
npx --no-install vitest run test/host-integration.test.ts -t "measures literal"
Remove-Item Env:CHARSET_LOOKUP_TIMINGS
npx --no-install vitest run test/host-integration.test.ts -t "counts only verified"
```

## Large directory tree and process completion

On Altior (Windows, Node 24.18.0, Pi 1.4.0), 2,048 synthetic CRLF files were split equally between GBK and UTF-8 in 32 modules three directories deep. One extra ignored file matched both queries. Every search returned exactly the visible target; grep also verified line 2. Each of four fresh test processes ran one first and ten warm queries per tool. The OS cache was uncontrolled.

Before the fix, both limit-one regression runs returned after signalling rg but before its close event (0 of 1 closed). After the fix, both returned with 1 of 1 closed. The extension ignores remaining stdout after reaching the verified limit and resolves on close. The previous GBK limit regression still passes. Windows verification: 315 passed, six skipped. The opt-in benchmark passed separately.

| Warm median in ms | Before, two runs | After, two runs |
| --- | --- | --- |
| Extension literal grep | 152.60 / 154.96 | 151.02 / 153.10 |
| Host filename find | 26.74 / 28.62 | 27.45 / 27.94 |

After the fix, first queries took 164.86 / 153.07 ms for grep and 31.64 / 29.09 ms for find. Warm maxima were 171.01 / 177.66 ms and 30.20 / 29.99 ms respectively. The full-tree query has one visible match and uses the default limit; these timings describe ordinary lookup, not the latency of stopping at the limit.

Independent post-fix warm median probes (two runs, ms): uncached rg discovery 0.23 / 0.20, rg --version 8.57 / 8.22, rg --files 18.74 / 19.77, read/decode/split of the tiny GBK target 0.97 / 0.89, host find entry to fd spawn event 4.93 / 5.21, fd --version 12.30 / 12.09. Version probes include process startup and exit. Listing includes traversal and capturing paths. These overlapping probes cannot be added or subtracted to attribute the full search. No stable ordinary-query speedup was established.

```powershell
$env:CHARSET_TREE_TIMINGS = Join-Path $env:TEMP "pi-charset-tree.json"
npx --no-install vitest run test/perf/search-tree.test.ts
Remove-Item Env:CHARSET_TREE_TIMINGS
```

## Paired content-search timing

The large-tree benchmark above now captures argv from each actual registered grep child and immediately replays the same executable and arguments against the same fixture. Two independent Windows processes each issued 11 queries per mode. The table gives the two warm medians in milliseconds after dropping the first pair. Each replay ran to completion. Registration, process observation and raw JSON capture are test-only.

| Query | Registered grep | Child spawn event to close, per pass | Direct replay, per pass | Synchronous stdout callbacks |
| --- | --- | --- | --- | --- |
| ASCII literal | 153.85 / 155.17 | 148.61 / 149.73 | 139.71 / 140.72 | 2.51 / 2.69 |
| Regex | 466.91 / 467.47 | 151+144+150 / 151+149+155 | 144+139+139 / 139+141+144 | 0.79 / 0.83 |
| Regex, limit one | 407.16 / 397.53 | 147+146+99 / 149+149+98 | 141+142+136 / 141+141+139 | 2.05 / 2.39 |

ASCII literals used one UTF-8 pass. Configured regex ran UTF-8, BIG5 and GB18030 in that order. Each pass produced one raw candidate; only the last pass matched the GBK file's classified encoding. A limit of one stopped that pass after validation. The ignored target stayed out. (Update 2026-12-05: since the ASCII-line fast path the target line is trusted in the first pass. With sequential passes that made the limit-one query a single rg child at 71 ms; since passes now run concurrently all three start, the first fill stops the other two, and the query takes about 117 ms on the same machine. The default-limit regex over the same tree dropped from 463 to 271 ms.) Callback spans include stream parsing and candidate validation and overlap child lifetime. The isolated tiny-file read/decode/split medians were 0.93 / 0.91 ms; cache-hit classification was not isolated from other callback work. OS caches were uncontrolled and replay always followed the registered query.

Most elapsed time was inside rg content scans on this tree. The measurements do not justify another change to the matcher or decoded-file cache. Reopen this investigation if a representative synthetic workload shows callback time dominates, for example with many legitimate matches requiring context. The same PowerShell command above reproduces the new measurements. Windows verification passed 316 tests with six skipped, including checks for invalid rg syntax, expired caller deadline, accepted-hit limits and child close.

## Formatter memory follow-up

Windows, Node 24.18.0 and Pi 1.4.0. The probe executes the formatter extracted from the pinned baseline or working copy with decoded synthetic rows and the installed host truncation code. It omits search and decoding. Each size used eight fresh processes in ABBA ABBA order with one pre-measurement GC. The two variants produced identical content and metadata digests. Run from the repository root:

```powershell
node test/perf/grep-format-memory.mjs
node --expose-gc test/perf/grep-format-memory.mjs bounded heavy profile
python -X utf8 test/perf/rg-memory-win.py
```

Medians below compare original / bounded. Three files with 96 hits each and context 64 took 5.8 / 7.2 ms. Joined bytes were 867,795 / 51,207. Neither exceeded the process's earlier RSS high-water mark at the median. With 384 hits per file and context 128, elapsed time was 71.0 / 66.7 ms, joined bytes 9,089,699 / 51,230, and increases in process RSS high-water mark 67.01 / 30.97 MiB. Heap-used increases sampled at the join were 8.40 / 7.18 MiB and 50.70 / 2.40 MiB respectively. Heap, external and array-buffer values are point samples subject to GC. External allocation changes cannot be attributed to formatting. Separate standalone rg passes reported observed working-set peaks of 7.55–8.04 MiB across both sizes.

The CPU sample attributed 129 ticks to anonymous frames and 13 to appendLine, including possible JIT inlining. It cannot isolate the previous end-to-end latency difference. Keep the bounded implementation. Revisit if repeated representative profiles isolate an actionable cost. Windows verify passed 318 tests, six skipped. `test/perf/results/windows-format-memory.json`, `test/perf/results/windows-format-profile.json`, `test/perf/results/windows-rg-memory.json`.


## Repository sample acceptance

The registered tools processed byte copies of three current working files: src/version.ts, src/grep.ts and docs/CONFIG-GUIDE.md. An independent line scan checked exact literal grep output with zero and one context line, including order, duplicate matches and exclusion of a matching .ignore decoy. A Markdown heading matched on line one. Native Pi find returned exactly the two expected TypeScript paths (membership checked without requiring host traversal order). Read matched normalized text. An isolated comment edit produced the expected bytes, repeating the obsolete edit failed without changing bytes, and the reverse edit restored the original. All three source files compared byte-for-byte equal after testing.

Altior Windows, Pi 1.4.0, one targeted run in ms: grep 52.73, context grep 34.62, native find 23.88, Markdown grep 27.14, read 6.66, edit 16.20. These sequential observations do not establish a speed comparison. Full verify passed 319 tests, six skipped, including the synthetic mixed-encoding C regressions. Git listed no tracked C files. Production C and model evaluation remain outside this acceptance.

```powershell
$env:CHARSET_SELF_TIMINGS='1'
npx --no-install vitest run test/host-integration.test.ts -t 'isolated repository samples'
Remove-Item Env:CHARSET_SELF_TIMINGS
```
