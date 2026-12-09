## 锁修复后的同口径复测 · 2026-12-09

Windows x64，NTFS。同一 MCP 脚本、32,768 字节 GBK/CRLF、每组独立进程预热 3 轮后计时 15 轮。四组轮换顺序，每个操作每组共 60 个样本。写入和编辑都传入 `expectedVersion`，并在计时外核对磁盘字节与版本。下表为毫秒，p50 / p95。

| 操作 | v0.2.3 Rust | 候选 Rust | v0.2.3 Node | 候选 Node |
| --- | ---: | ---: | ---: | ---: |
| 读取 | 0.33 / 0.54 | 0.33 / 0.45 | 1.56 / 2.25 | 1.71 / 2.48 |
| 带版本写入 | 12.34 / 14.19 | 12.57 / 13.82 | 8.66 / 9.96 | 8.75 / 10.96 |
| 内容不变的写入 | 5.30 / 6.41 | 1.21 / 1.69 | 4.51 / 5.39 | 4.74 / 5.78 |
| 带版本编辑 | 12.35 / 13.51 | 12.68 / 13.79 | 9.24 / 10.55 | 9.56 / 11.29 |

候选 Rust 的无变化写入中位数提速 4.38 倍，实际写入及编辑中位数分别增加 1.8% 和 2.6%。签名与防病毒扫描的贡献未单独测量。

构建候选产物后，从仓库根目录运行。参数依次是 v0.2.3 Rust、候选 Rust、v0.2.3 Node 和候选 Node 的 MCP 入口。

```powershell
$env:PI_CHARSET_EXPERIMENTAL_SKIP_TEMP_SYNC = "0"
node test/perf/native-review-v022.mjs "$env:APPDATA/npm/node_modules/pi-charset/bin/pi-charset-mcp-win32-x64.exe" rust/target/release/pi-charset-mcp.exe "$env:APPDATA/npm/node_modules/pi-charset/tools/pi-charset-mcp.mjs" tools/pi-charset-mcp.mjs
```

仓库内的原始样本及产物哈希见 `test/perf/results/windows-lock-review-v024.json`。

## v0.2.4 锁内容修复 · 2026-12-08

隔离测试中，固定声明内容的锁周期中位数为 1.07 ms，变化内容为 4.68 ms。测试未单独测量防病毒扫描和签名的影响。

先前的小文件写入与编辑数据使用了不同的文件大小和版本参数，不能用于版本间比较。

## v0.2.3 发版轮次 · 2026-12-08

本次发布承接 v0.2.2 候选版评审。在当次 Windows 测试中，冷分页搜索提速，32 KiB UTF-8 全量写入耗时仍高于 Node。

**收掉的性能缺口。**
- 冷 `page={}` 直通扫描是串行的：300 个新 32 KiB GBK 文件实测 **冷 282 ms / 热 25 ms**，原因是逐文件支付实时扫描器延迟。`search_page` 改为并行遍历 + 每工作线程缓冲 + BTreeMap 合并（游标过滤保持精确）：**282 -> 41 ms（6.9 倍），比 Node 参照（86 ms）快 2.1 倍**；索引模式冷首页（52 ms）同样快于 Node。`bypassIndex` 的 schema 描述写明取舍（冷单页 vs 多页翻页），客户端可自行选择。
- 32 KiB UTF-8 写入中位数为 9.36 和 8.30 ms。发布工作流支持签名，但这组测试没有测量签名的影响。

**Windows NTFS A/B/A/B（安装版 v0.2.2 对 0.2.3，300 x 32 KiB GBK，30 样本）：** 读 p50 1.49 -> 0.28 ms（5.3 倍）、4 文件补丁 64.79 -> 19.12 ms（3.4 倍）、热搜索 0.51 -> 0.27 ms（1.9 倍）、16 路并发热搜索 3.44 -> 1.77 ms（1.9 倍）、带校验写 15.62 -> 12.59 ms（1.24 倍）、带校验编辑 15.25 -> 12.24 ms（1.25 倍）；1 MiB GBK 首读 152.58 -> 7.95 ms（19 倍）、写 83.76 -> 18.09 ms、编辑 78.11 -> 13.19 ms。原始样本：`test/perf/results/windows-native-review-v022.json`。写入计时包含持久化刷盘。

**打标前跑过的门禁：**`cargo test --release` 13 + 8 通过；`PI_CHARSET_REQUIRE_RUST=1 npm run verify` 65 文件 / 671 测试 + check-release（37 份 Markdown、tarball）；`node tools/candidate-gate.mjs` 用真实 0.2.3 tarball（0.65 MiB）加 2.96 MiB 原生二进制完成暂存，校验两个后端身份，并对暂存包跑了 105 项差分测试。

# 实施进度与基准记录

## 原生正确性、宿主调用与并发 · 2026-12-08

候选版修复了 v0.2.2 复现的五组缺陷，包括新建 UTF-16 文件后无法读回、同等优先级覆盖顺序、子目录搜索的祖先规则继承、增量索引与忽略规则、修改结果字段兼容。后续原生性能优化与加固还包括：单遍构建的 O(1) CJK 编码/回环查表（并修正严格 GBK 校验中单字节 `0x80` 欧元符号判定）、统一 Windows `FileStamp` 标识及闸门 2 写后热快照复用、带时间戳签名校验的零配置同目录探测缓存、单句柄 Win32 打开/校验与 `FILE_ATTRIBUTE_TEMPORARY` + POSIX `FileDispositionInfoEx` 锁释放、多文件补丁 `apply_patch` 并行临时文件预落盘刷盘、`OnceLock` 缓存结构定义配原地单遍 JSON-RPC 参数校验（含 `minItems`/`maxItems` 与 `patterns[]` `1..16` 条限制）、按单根目录分配全量索引预算配 LRU 淘汰、共享工作区可达作用域缓存、游标分页（`page`）命中暖索引及无法监视祖先目录时的配置文件戳兜底。

测试环境为 Windows x64、Node 24.18.0。运行 `node test/perf/native-review-v022.mjs <已发布二进制> <候选二进制>` 对比已安装的 v0.2.2 Rust 二进制与候选版。按 ABBA 顺序运行，每个二进制、每项任务取 30 个计时样本，语料包括 300 份合成 32 KiB GBK 文件和单独的读写目标。每次修改后都核对字节。耗时包含 JSON-RPC、处理和返回结果。首查耗时按 A/B/B/A 运行顺序为 214.98、94.96、90.56 和 124.65 ms。原始样本在仓库的 `test/perf/results/windows-native-review-v022.json`。

| 任务 | v0.2.2 p50 / p95（ms） | 候选版 p50 / p95（ms） |
| --- | ---: | ---: |
| read | 1.49 / 1.90 | 0.28 / 0.54 |
| checkedWrite | 15.62 / 17.94 | 12.59 / 13.54 |
| unchangedWrite | 5.92 / 7.20 | 5.21 / 5.93 |
| checkedEdit | 15.25 / 16.50 | 12.24 / 12.83 |
| patch4 | 64.79 / 71.56 | 19.12 / 21.08 |
| hotGrep | 0.51 / 0.84 | 0.27 / 0.51 |
| hotGrep16 | 3.44 / 3.96 | 1.77 / 2.05 |

在跨体积与游标分页矩阵对比中（计时前先预读新建样本以预热文件系统缓存），候选版 1 MiB GBK 读/写/空写耗时较 v0.2.2 下降 4.6 倍至 20.8 倍，且在 1 MiB GBK 全操作及热分页搜索上全面领先 Node MCP（`dist/mcp/server.js`）。32 KiB UTF-8 全量写入中位数为 Rust 9.36 ms、Node 8.30 ms。

| 矩阵对比（p50 ms） | v0.2.2 Rust | 候选版 Rust | Node MCP |
| --- | ---: | ---: | ---: |
| 32 KiB UTF-8 `read1 / read2` | 0.91 / 0.45 | 0.71 / 0.46 | 4.94 / 1.83 |
| 32 KiB UTF-8 `write / noop / edit` | 12.15 / 5.45 / 12.12 | 9.36 / 4.70 / 8.50 | 8.30 / 7.43 / 9.05 |
| 32 KiB GBK `read1 / read2` | 10.21 / 0.71 | 5.41 / 0.55 | 2.55 / 0.92 |
| 32 KiB GBK `write / noop / edit` | 12.63 / 7.83 / 12.50 | 9.18 / 4.64 / 9.03 | 9.31 / 5.04 / 9.48 |
| 1 MiB GBK `read1 / read2` | 152.58 / 1.23 | 7.95 / 1.21 | 8.98 / 2.14 |
| 1 MiB GBK `write / noop / edit` | 83.76 / 219.82 / 78.11 | 18.09 / 10.59 / 13.19 | 28.54 / 21.11 / 18.39 |
| 300 x 32 KiB GBK `coldPage / warmPage` | 无此特性 | 113.03 / 13.14 | 60.03 / 55.82 |

Windows 上的真实 Codex 和 Claude Code 会话在合成 GBK/CRLF 源文件上调用了 MCP 搜索、读取与编辑。Codex 还调用候选版完成多字面量两页搜索和编辑，再传入过期 SHA-1 并收到拒绝。Claude Code 会优先把 `structuredContent` 交给模型，因此两种后端也在其中返回源码和命中行。`test/pi-cli-end-to-end.test.ts` 用真实 Pi 1.8.0 CLI 和本地脚本模型端点，验证原生搜索、读取、编辑与读回。Antigravity 1.5.26 显示注册已启用，第二次真实回合成功执行 `charset_read`。`charset_grep` 在分发前被无交互权限规则拒绝。测试沿用现有应用权限。

### 工程验收与剩余架构

宿主注册证明工具可发现。客户端返回真实工具事件和结果，才证明接入可运行。磁盘字节一致、过期版本被明确拒绝，则验证修改保护。根据评审反例和此前缺少宿主调用证据的情况，本轮重点验证后两项，并独立测量性能。

| 术语 | 在本项目中的验收 | 参考 |
| --- | --- | --- |
| 结构化工具结果 | 通过真实宿主把已解码的正文、命中行和类型明确的字段传给模型。 | [MCP 工具](https://modelcontextprotocol.io/specification/2025-06-18/server/tools) |
| 条件写入 | 用读取取得的 SHA-1 进行修改，验证目标已变时返回冲突。 | [HTTP If-Match](https://www.rfc-editor.org/rfc/rfc9110.html#name-if-match) |
| 忽略规则遍历 | 上层规则改变后，增量索引的结果与完整遍历一致。 | [Git 忽略规则](https://git-scm.com/docs/gitignore) |
| 同键请求合并 | 相同规范化根目录的并发查询共享一次索引构建。 | [Go singleflight](https://pkg.go.dev/golang.org/x/sync/singleflight) |
| 游标分页 | 按路径和行号续查，保持所有命中可取。 | [Stripe 游标分页](https://docs.stripe.com/api/pagination) |
| 协作式取消 | 在等待和扫描过程中的工作节点检查取消信号。 | [AbortSignal](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal) |
| 分阶段性能剖析 | 分别为写入准备、刷盘、替换、读回校验计时。 | [Go 性能诊断](https://go.dev/doc/diagnostics#profiling) |
| 编译数据库 | 用选定构建目标验证 C 函数的有效定义。 | [clangd 编译命令](https://clangd.llvm.org/design/compile-commands) |

HTTP 的条件请求提供版本校验模型，文件替换还要复核文件身份与字节。缓存的同键请求合并可复用索引初建，工作区还需处理外部写入和各查询的取消信号。编译器工具提供构建目标和有效声明，依赖准确的编译命令及编码位置映射。

本地 clangd 原型以 UTF-8 视图打开一份合成 GBK 文件。切换两份编译数据库后，同一调用分别解析到第 3 行和第 5 行定义，原文件 SHA-1 一致。工作区声明优先搜索和 C 语义引用仍待产品化，需要目标选择、位置映射及真实构建数据验证。Pi 修改仍走 TypeScript，迁移需验证共享读回执、撤销边界和写入发出后的失败。Windows 分阶段性能剖析、全进程资源量和剩余 Antigravity、Cursor 测试仍待完成。

## 补丁规划与原生工具兼容性 · 2026-12-06

在 Windows、Node 24.18.0 上对比发布提交 `73bcc85` 和工作区。分别构建两版，在候选版运行 `node --expose-gc test/perf/patch-workloads.mjs`。设置 `CHARSET_DIST` 为基线构建目录的绝对路径即可切换版本。计时包括补丁规划和组装结果，计时结束后用独立预期值校验全文。按基线、候选、候选、基线的顺序启动四个独立进程，每组预热后取九次测量的中位数。原始样本见 `test/perf/results/windows-patch-workloads.json`。

| 任务 | 基线两轮中位数 | 候选版两轮中位数 |
| --- | ---: | ---: |
| 24,001 行普通文件，无行号锚点的短补丁 | 1.97 / 2.10 ms | 1.44 / 1.49 ms |
| 24,001 行重复内容，1,024 行相同上下文后接唯一末行 | 266.76 / 261.37 ms | 1.42 / 1.42 ms |
| 一百万个双字节行，每份行索引在强制垃圾回收后占用的 JS 堆 | 74,433,677 / 74,433,757 B | 22,477 / 22,477 B |

内存测试在同一源字符串上保留三份索引，计算每份的堆增量。源文本、临时对象、文件缓存和宿主进程另计。端到端写入还涉及文件读写、解码、字节校验和宿主输出。

**算法依据。** 每消费一行，KMP 状态表示已读行的后缀能匹配的最长补丁前缀长度。失配时沿前缀表退回，完整命中后退到最长真后缀，因此重叠命中也会计数。每次回退都消耗先前增长的前缀长度，每段补丁的行比较次数呈线性，单次字符串比较的成本还取决于行长。稀疏索引每 256 行记录一次起点，从该位置每经过一个 LF 就得到下一行起点。末行以源文本长度为终点，覆盖无末尾换行的文件。`test/planner-properties.test.ts` 用枚举结果核对匹配位置，用独立分词器核对行偏移。

**接入选择。** Pi 通过扩展保留原生工具名和输出格式。其他宿主连接一个 stdio MCP 服务，使用七个工具处理混合编码内容。Git、构建和文件名查找沿用原生命令。宿主从服务以外写入文件时，不经过其编码校验。对编码已知的纯 UTF-8 目录，延时敏感的全目录正则查询可以优先用原生搜索。Pi 1.8.0、200 文件的实测中，两种工具在 UTF-8 目录都找到了 20 条中文。换成相同内容的 GBK 目录后，扩展找到 20 条，原生返回零条。UTF-8 零命中正则样本中，扩展耗时 191 ms，原生耗时 57.9 ms。

**历史缺陷与验证方式。** 各类性质使用不同的判定依据。其他宿主与发布用例见[验收矩阵](ACCEPTANCE.md)。

| 以往修复 | 可观察的约束 | 验证依据 |
| --- | --- | --- |
| 编码写入、权限、损坏的 BOM、硬链接（`83c38df`、`48bd4c1`、`439d38b`、`6c6f1a0`） | 拒写后目标、另一链接的字节和目录内容保持原样 | `regressions.test.ts` 组合文件名、换行和拒写条件，`invariants.test.ts` 穷举有限编码域 |
| 搜索编辑验收、编码家族、路径别名（`8f9e98e`、`803d5c5`、`ab27a68`、`57849f8`） | 保留编辑范围外的字节，仅计入已核验命中，别名指向同一文件版本 | `invariants.test.ts`、`classify.test.ts`、`cache-consistency.test.ts` 及 `undo.test.ts` 的操作系统用例 |
| 流式分块、Pi 接口、撤销（`c56e5a4`、`a22fedd`、`a9d611f`） | 分块保留解码结果，宿主能解析输出，过期版本在写入前失败 | 带种子的流和编辑属性测试、`native-parity.test.ts`、`cross-process-and-faults.test.ts` |
| 独立安装包与 Codex 配置（`4f92d30`、`2880644`、`73bcc85`） | 不安装 Pi 也能启动 MCP，安装器保留用户选择，消息拆包不改变内容 | 真实安装包门禁、`setup-adapters.test.ts`、`mcp-framing.test.ts` |

**反例与边界。** 局部样本可能倾向 Shift_JIS，而全文件仅 GB 家族能无损往返。候选顺序会影响缓存判定。只限制总字节数的缓存可以积累任意多个空文件条目。这些情况都已补回归。八位行标签只有 256 个取值，多个写入方应校验文件版本。多文件预检和逐文件替换无法保证进程崩溃时跨文件同时提交。属性测试、操作系统集成测试和依赖审计各有适用范围。用户满意度尚无直接测量，整个系统也没有无缺陷的形式化证明。

## 第一性原理优化、精简与形式化不变量轮次 · 2026-12-05

围绕四个目标——大幅提速降内存、删除冗余重复代码、把历史修过的每个缺陷变成属性测试、找出所有隐式不变量并形式化证明或反例修复：

- **零分配 DBCS 往返 DFA 与可编码位图（`src/encoding/fast-codec.ts`）**：直接从 `iconv-lite` 的 `DBCSCodec` 映射表编译状态机与 BMP 位图（遇到多码点组合序列如 Big5-HKSCS 或非 GB18030 的罕见 4 字节项如 GBK `U+E7C7` 时自动回退 `iconv-lite`）。在全部 7 个 CJK 编码上穷举校验全部 231,168 个 1 字节与高引导 2 字节序列，以及全部 655,360 个 BMP 码点（`test/invariants.test.ts`）。同时将模块导入时 12,000 次 `COMMON_HAN` 解码改为惰性 2 次整块解码（`src/encoding/common-scripts.ts`），行尾扫描改用 SIMD `indexOf`，消除 `loadSnapshot`、`prepareEditOutput`、`encodeForWrite` 与 `verifyWritten` 中的重复整文件编解码。
- **O(改动窗口) 编辑差异引擎（`src/edit/tool.ts`）**：大于 16 KiB 的文件通过 `buildWindowedEditDiff` 做一次零拷贝 `indexOf("\n")` 扫描（O(1) 环形缓冲内存）定位 `plan.ranges` 所在窗口，仅在改动窗口上调用 `generateDiffString` 与 `generateUnifiedPatch`。在 200 组随机单/多点编辑计划上与全文件 diff/patch 逐字节一致（`test/invariants.test.ts`）。
- **免重读 + 去 ConHost 开销的 Windows `grep`（`src/grep.ts`）**：`context=0` 且搜索趟编码家族与文件一致时直接复用 ripgrep 已解码行文本；补充 `--no-config`；对齐 Pi 原生 `grep` 移除 `windowsHide: true`（Windows 上 `CREATE_NO_WINDOW` 会为每次 `rg` 启动额外增加约 15 ms ConHost 开销）；修复 `stop` 信号监听器泄漏。
- **发现并修复的反例**：
  1. `incompleteUtf8Tail`（`src/encoding/stream-transcode.ts`）此前接受非法 UTF-8 引导字节 `0xC0`、`0xC1`、`0xF5..0xFF` 及非法次字节（`0xE0 0x80`、`0xED 0xA0`），会把在 `0xC0`（如“来/老/类”）处截断的 GBK 流误判为合法 UTF-8；另外在 `sampleBytes` 边界切开多字节 CJK 字符也会把合法 CJK 流判成 `unknown`。两处均已修复并对照 RFC 3629 穷举证明。
  2. `inferFromSiblings`（`src/config.ts`）此前拼接兄弟文件前 4 KB 原始字节，超过 4 KB ASCII 文件头会丢失非 ASCII 样本且跨文件拼接可能错位；改为逐文件从首个非 ASCII 字节切片累计评分（`decideFamilyFromBuffers`）。
  3. 删除 `src/resolve.ts` 中的死函数 `bomBytes`，并收敛 `src/config.ts`、`src/resolve.ts`、`src/operations.ts`、`src/encoding/classify.ts` 与 `src/encoding/mime.ts` 中的重复配置解析、自适应规则构造、拒写模板与二进制头解析代码。

| 实测工作负载（Windows 11，Node 24.18.0，Pi 1.4.0） | 改动前 | 改动后 | 提速 / 结果 |
| --- | ---: | ---: | --- |
| 10 MiB UTF-8 编辑总耗时 / `diff` 阶段（5 处编辑） | 415 / ~357 ms | **67.6 / 6.7 ms** | **总耗时 6.1× / `diff` 约 53×** |
| 10 MiB GBK 编辑总耗时 / `encode` / `diff`（ICU 解码 + 原始字节拼接） | 879 / ~100 / 409 ms | **132.8 / 23.6 / 9.9 ms** | **总耗时 6.6× / `diff` 约 41×** |
| 10 MiB GB18030 编辑总耗时 / `encode`（每行含 4 字节辅助平面字，原始字节拼接） | 808 / ~123 ms | **184.2 / 32.4 ms** | **总耗时 4.4× / `encode` 3.8×** |
| 1 MiB UTF-8 / GBK / GB18030 / UTF-16LE 编辑总耗时（5 处编辑） | 45–96 ms | **13.1 / 18.5 / 23.1 / 13.9 ms** | **3.5–5.0× 提速**（`encode`：**0.2–1.7 ms**，`diff`：**0.6–0.8 ms**） |
| 1 MiB GBK `read` / 带校验 `write`（`io-latency`） | 25 / 100 ms | **9–12 / 29–42 ms** | **约 2.5× / 3× 提速** |
| 零配置读取：408 KB GBK / 16 个 GBK 兄弟中的 ASCII（冷态） | 8.0 / 28.0 ms | **5.7 / 13.7 ms** | **1.4× / 2.0× 提速** |
| 7 MB GBK 文件深处单命中，上下文 5（冷分类器） | 100 ms | **48.5 ms** | **2.1× 提速** |
| `grep` UTF-8 树：ASCII 字面量 / 中文 + 上下文 1 | 37.9 / 33.6 ms | **17.0 / 17.0 ms** | **追平原生 Pi grep（16.7 / 16.7 ms）** |
| `grep` GBK 树：中文字面量 / 中文 + 上下文 1 | 34.2 / 35.1 ms | **19.7 / 19.2 ms** | **比原生快 3.2×（原生 63 / 59.8 ms 且 0 命中）** |

- **商业前列四范式编辑与 OMP/Aider/Codex 增强（`src/edit/hashline.ts`、`src/edit/patch.ts`、`src/edit/apply-patch.ts`、`src/edit/tool.ts`、`src/grep.ts`）**：将 Search/Replace、Hashline（`read`/`grep` `<行号>:<2位hex>|` 锚点、`#`/`L` 方言兼容、安全回显前缀吸收、±25 行漂移提示与去重上下文的 `HASH_MISMATCH` 恢复、`NOOP_LOOP` 护栏）、Apply Patch（Codex `*** Begin Patch` / `*** Begin Patch ***`、Aider 单/多文件 `SEARCH/REPLACE` 块与 Git unified diff，含全有或全无预检与有序无死锁多路径加锁）及 Whole File 全部归一到 `PlannedText` IR。已由 `test/edit-modes.test.ts` 与 `test/invariants.test.ts`（39.3 万项 `fastEncodeDbcs`、9.8 万项 ICU `fastDecodeDbcs` 与 `spliceEditedBytes` 穷举等价证明）验证。
- **整批原子 `/charset-undo`、统一缓存证据、异步热路径与多行 `read(outline=true)`（`src/journal.ts`、`src/encoding/file-stamp.ts`、`src/read-view.ts`、`src/config.ts`、`src/grep.ts`、`src/operations.ts`、`src/shell.ts`、`src/index.ts`）**：多文件 `apply_patch` 的全部变更归入同一 `batchId`，`/charset-undo`（或 `/charset-undo b<批次号>`）在有序多路径锁下先对整批文件做全有或全无预检再原子回滚（先恢复重命名源文件再删除目标文件、拦截外部修改与乱序撤销、32 MiB 上限下整批淘汰过期批次）。四处缓存（`classify`、`config`、`siblingInference`、`grep` `LineSource`）统一采用 `FileStamp`（`dev`/`ino`/`size`/`mtimeMs`/`ctimeMs`）证据，并经由 `invalidatePathCaches` 在 `write`/`edit`/`apply_patch`/`undo` 同步失效；兄弟推断、`rg` 探测、`read`/`/charset-status` 配置读取与 Windows `chcp` 探测均切至异步非阻塞热路径，`grep` 冷命中复用已读字节避免二次读盘。升级 `read(outline=true)` 支持多行签名有界前瞻、多行/嵌套注释与 Python 文档字符串及 Markdown 代码围栏免疫，并扩展多语言覆盖，保持 O(N) 线性耗时与精确 `<行号>:<2位hex>|` 锚点（`test/undo.test.ts`、`test/token-engine.test.ts`、`test/cache-consistency.test.ts`）。

**第四次托管运行**（`277203f` 上的 [47495906387](https://github.com/ethan-blue/pi-charset/actions/runs/47495906387)，搜索趟并行；`hosted-<os>-bench-round4.json`）。2048 文件目录树上的正则 Ubuntu 39 → 16 ms，托管 Windows 266 → 123 ms；上限为 1 的查询 Ubuntu 10 → 8 ms，Windows 81 → 123 ms——被停掉的两趟现在要付出启动与收尾的代价。标识符搜索 6.7 / 47 ms，60 文件冷字面量搜索 288 / 318 ms。

## 原生工具与 pi-charset 同台对照 · 2026-12-05

`test/perf/grep-native-vs-charset.test.ts` 在两棵相同的 200 文件树（一棵 UTF-8，一棵 GBK）上用同样的四个查询运行 Pi 原生 `grep` 与编码感知 `grep`；`test/perf/results/windows-native-vs-charset.json` 保存全部记录。这里测量的改动是编码趟并行：它们是相互独立的 ripgrep 扫描，查询现在等最慢的一趟而不是总和，第一个凑满上限的趟会停掉其他趟。

| 查询，热态中位数 ms | 树 | 原生 | 串行搜索趟 | 并行搜索趟 | 原生结果 | 本扩展结果 |
| --- | --- | ---: | ---: | ---: | --- | --- |
| ASCII 标识符，字面量，上限 20 | UTF-8 | 17.6 | 38.2 | 37.9 | 20 条 | 20 条 |
| 中文字面量，上限 20 | UTF-8 | 15.8 | 31.4 | 31.4 | 20 条 | 20 条 |
| 汉字类正则，上限 20 | UTF-8 | 58.5 | 148.8 | 92.7 | 0 条 | 0 条 |
| 中文字面量，上下文 1，上限 5 | UTF-8 | 16.7 | 33.6 | 33.6 | 5 块 | 5 块 |
| ASCII 标识符，字面量，上限 20 | GBK | 26.7 | 53.0 | 48.8 | 20 条，**120 个 U+FFFD** | 20 条，无 U+FFFD |
| 中文字面量，上限 20 | GBK | 62.0 | 108.9 | 34.2 | **No matches found** | 20 条 |
| 汉字类正则，上限 20 | GBK | 63.5 | 153.1 | 97.5 | 0 条 | 0 条 |
| 中文字面量，上下文 1，上限 5 | GBK | 59.2 | 105.9 | 35.1 | **No matches found** | 5 块 |

在 UTF-8 树上两者返回相同的行，扩展每次查询多花 15–35 ms 做分类与取行，低于人能察觉的程度。在 GBK 树上原生工具对中文无从下手，对 ASCII 标识符则把每条中文注释都返回成 U+FFFD；扩展结果正确，且在搜索趟并行之后比原生那次失败的查询还快。UTF-8 树上剩下的差距是汉字类正则：扩展总要跑一趟纯 UTF-8 树永远不需要的 GB18030，200 文件上为 93 ms 对 58 ms。

## 可靠性轮次 · 2026-12-05

由一条标准驱动——写错一次也不可接受——以及 Aider 用 git 而非更多机制让编辑变安全的做法（[DESIGN-REVIEW.md](./DESIGN-REVIEW.md)第四节）。

**可能静默写错的那条路。** 对五个 CJK 家族的探针显示，决定家族的是候选顺序而不是字节：零配置下 Big5、Shift_JIS 和 EUC-KR 文件全被判成 GBK，显示为花码（`琌代刚祘`、`偙傟偼僥僗僩`、`捞巴篮 抛胶飘`），因为它们的字节同样能按 GBK 往返。所有门禁都沉默：未触及的字节保持原样，只有新文本会以 GBK 编码写进 Big5、日文或韩文文件，造成混合编码。分类器现在对每个能往返的家族从首个非 ASCII 字节起解码 8 KB 样本并评分：中文家族看常用与高频汉字（加载时从 GB2312 一级字与 Big5 常用区段派生，另加手写高频表），日文看假名加常用日文汉字，韩文看偏斜分布的谚文，脚本加分设有最小证据量。差距低于 0.15 即标记 `crossFamilyAmbiguous`：`read` 按最佳猜测显示并警告，`write`/`edit` 以 `AMBIGUOUS_ENCODING` 拒绝非 ASCII 内容；ASCII 替换始终允许；声明的 `encoding` 优先。兄弟推断使用同一判定，Big5 目录的新文件按 Big5 写入。17 个探针案例，包括同一句话的 GBK 与 Big5 两版、两种字体的粤语、三个音节的韩文和含假名的 GBK，全部判对（`test/family.test.ts`）。代价为每次分类 0.2–0.5 ms（五次 8 KB 样本解码），只在冷分类器搜索中可见（60 个命中文件约 +30 ms），读取路径不受影响。

**Aider 式撤销。** 每次通过验证的 `write` 和 `edit` 都把被替换的字节记入有界的会话日志。`/charset-undo` 恢复最近一条，或由 `list`、序号、路径指定的那条；扩展新建的文件则删除；文件在写入后有改动或被删除时拒绝，对应 Aider 的脏检查、父提交存在检查与推送检查。恢复后的字节成为会话的已读版本，下一次编辑不会过期。`autoCommit: true` 加上 Aider 的提交步骤：`git add` 该文件，`git commit -m … -- <file>`，其他已暂存的改动保持暂存；提交失败只产生提示，绝不影响写入结果。两者均由 `test/undo.test.ts` 覆盖；命令与其余三个一起注册。

## 审计与优化轮次 · 2026-12-05

在 `d2da356` 之后对源码的一次完整梳理，由五个问题驱动：提升性能、删除无用代码、找出边界条件、重新审视设计、打磨。设计层面的结论见 [DESIGN-REVIEW.md](./DESIGN-REVIEW.md)；本节记录改了什么以及测量结果。

**时间花在哪里。** 分类器为每个消费者都计算穷尽的七候选列表，却只有 `/charset-init` 读取它；同一批字节还会按推断出的规则再分类一次。为 ASCII 文件和新文件推断编码的兄弟扫描在每次此类读写时都无缓存地执行。`grep` 里纯 ASCII 的命中行会被分类并读取文件，而 ASCII 在所有受支持编码里都相同。

| 改动 | 之前 | 之后 |
| --- | ---: | ---: |
| 零配置读取 GBK 文件（408 KB），冷缓存 | 36 ms | 8 ms |
| 在有 16 个 GBK 兄弟的目录里读 ASCII 文件，冷缓存 | 89 ms | 28 ms |
| 同一文件再读一次，目录缓存命中 | 每次 93 ms | 1.9 ms |
| 读取并编辑一次 GBK 文件，冷缓存 | 125 ms | 36 ms |
| 60 个 GBK 文件中的标识符搜索，ASCII 命中行，冷分类器 | 293 ms | 44 ms（ripgrep 自身的扫描） |

机制：`classifyBuffer` 新增 `candidateOrder` 与 WeakMap 判定记忆；`inferAdaptiveRule` 按最窄优先、首个通过即停分类，并记录判定供读写计划复用；`inferFromSiblings` 跨所有传统编码兄弟逐个候选测试、最窄优先，得到与穷尽列表相同的公共编码，并按目录缓存在所选兄弟的大小与 mtime 签名之后。`grep` 对 ripgrep 给出的纯 ASCII 行直接信任，不碰文件。原始样本：`test/perf/results/windows-read-zero-config.json` 与 `windows-grep-hits.json` 的 `round2` 块；设置 `CHARSET_READ_TIMINGS` / `CHARSET_HITS_TIMINGS` 复现。

**审计发现的 bug。** 零配置下按规则的 UTF-8 偏好二次分类会把无法判定的字节标成 `config/undecidable`，于是 (a) 读取时 UNKNOWN 提示从不出现，(b) `write` 会用 UTF-8 覆盖这些字节，而闸门 3 承诺的是拒绝。复用第一次判定同时修掉两者；`test/zero-config.test.ts` 现在覆盖提示、编辑拒绝与写入拒绝。另修复：`write` 的硬链接拒绝在替换前报告，不再被通用的写入失败包裹；名为 `..notes` 的文件在 grep 输出里不再丢失相对路径。

**行为变更。** 纯 ASCII 行上的命中现在即使文件编码无法判定也会显示，因为该行在任何编码下都相同；此类文件中的非 ASCII 行仍然隐藏，`context` 退化为只输出命中行。二进制文件不受影响，因为 ripgrep 对它们不产生匹配。

**已删除。** `verdictForBuffer`（它还缺少缓存的 limited 条目规则）、`planBomBytes`、`detectLineEnding`、`detectLineEndingFromText`、`buildEncodingGroups`、`globDirPrefix`。`sysnote.ts` 改为异步遍历，不再在会话开始时阻塞宿主循环。

## 候选版验收 · 2026-12-03

基线为 `bed85e5`（v0.1.4）。实现从本地提交 `202fc73`（v0.1.5-rc.1）开始，本轮验收修复已提交为 `8f9e98e`。

| 任务 | 验收证据 |
| --- | --- |
| T01 宿主与契约 | 锁文件固定宿主版本，基线 SHA 已记录。兼容测试断言实际运行的 Pi 版本，并通过真实加载器加载扩展。 |
| T02–T03 规划与预览 | 共享计划在同一快照中定位唯一、不交叠的区间。预览与执行测试覆盖陈旧计划和参数变化。 |
| T04–T06 观察、提交与诊断 | 会话基线、文件身份复核及原子替换有冲突与故障注入测试。新增逐字节测试，确认会被判成二进制的编辑结果在写前拒绝，并验证 JSON 转义后的诊断摘录仍满足字节预算。恢复错误码见编辑契约。 |
| T07 正确性与宿主集成 | Windows 11 / Node 24.18.0 上，Pi 0.84.0、1.4.0、1.7.0 与全局安装的 1.8.0 均通过 `npm run verify`；`ab27a68` 上各宿主 354 项通过、6 项跳过。原生共享锁测试已执行。跳过项为两项 POSIX 测试和四项按需基准。`ab27a68` 的[托管 CI](https://github.com/ethan-blue/pi-charset/actions/runs/47492178717) 七个 job 全部通过：`ubuntu-latest` 在 Node 22、24 与 Pi 0.84.0、1.4.0、1.7.0 下每个 job 354 项通过、6 项跳过，POSIX 权限位与符号链接用例已执行；`windows-latest` 在 Node 22、24 与 Pi 1.4.0、1.7.0 下每个 job 354 项通过、6 项跳过。新增两种 UTF-16 BOM 搜索与裸 CR 行号用例。 |
| T08 性能与打包 | 以实际打包清单校验相对链接；在干净目录离线安装真实 tarball 后，Pi 1.4.0 RPC 返回全部三个 charset 命令。使用模拟 GitHub CLI 检查了稳定版和预发布在创建与更新时的参数。成对模型任务对照见 [MODEL-EVAL.md](./MODEL-EVAL.md)。 |

成对模型任务对照在一棵天然混有 GBK 与 UTF-8 文件的真实中文竞赛工程上运行了 720 次无头 Pi 会话（[MODEL-EVAL.md](./MODEL-EVAL.md)）：360 次以 `glm-5.3-flash` 覆盖三个语料变体，另 360 次为思考等级、`glm-5.4` 与带配置 `.pi-charset.json` 的补充。主实验 360 次中，原生臂 180 次通过 87 次，静默破坏 81 个文件；pi-charset 180/180 通过，token 少 65%，在 UTF-8 文件上没有可测开销，也没有连带修改。补充实验在每个设置下都重现了同样的分化。负责人自己的生产语料未经测试，以该竞赛语料代替。候选版没有远程发布标签，负责人已决定不发布。Raw splice、Hashline、patch 输入和多文件事务均在本候选版范围之外。

### 编辑耗时复测

在 Windows 11、Node 24.18.0、Pi 1.4.0 和本机 NTFS 夹具上，使用同一套逐字节校验的基准，按基线、候选、候选、基线顺序比较 v0.1.4 与候选版。36 个场景各有每版本 60 个热态样本，首次观测单列，未清空操作系统缓存。首轮有 35 个场景满足原方案的 p95 增幅不超过 20% 的门槛。10 KiB 的 UTF-16LE 文件执行 20 处编辑时，p95 为 12.15 ms 和 14.61 ms（+20.28%）。针对该场景以每版本 240 个热态样本复测，p95 为 11.00 ms 和 12.19 ms（+10.81%）。保留原校验与两次实测。

仓库文件 `test/perf/results/windows-edit-acceptance.json` 保存四轮逐次样本、专项复测和 12 组候选版分阶段计时。在 1 MiB、5 处编辑场景，差异生成在四种编码中均是中位数最高的阶段。解码阶段包含快照 I/O，提交阶段包含校验，不能单独归因于 CPU 或操作系统 I/O。用[基准命令](EDIT-ENGINE.md)复现时，完整轮次设置 `CHARSET_BENCH_RUNS=32`。专项复测设置 `CHARSET_BENCH_FILTER=^UTF-16LE:10:20$` 和 `CHARSET_BENCH_RUNS=122`。

基线轮次将 `git archive bed85e5` 解包到临时目录，两边使用相同的已安装锁文件依赖。单独把 `test/perf/edit-engine.bench.test.ts` 复制到基线目录，每边的测试都会调用各自的工具注册入口。

### 搜索的逐命中文件访问

此前搜索对每个有命中的文件都整文件解码，并用只有 `/charset-init` 才需要的穷尽候选列表做分类。在 Windows 11、Node 24.18.0 上，对 60 个 236 KB 的 GBK 文件做首次搜索耗时 985 ms，其中 ripgrep 占 51 ms，分类约占 750 ms（每个文件七个候选编码各做一次往返）。改动两处：命中文件改用 `exhaustive: false` 分类，在首个无损候选处停止；行文本改由按文件的读取器提供，超过 64 KB 的文件只解码请求的行范围，同一文件请求满 64 行后切换为一次整文件解码，避免密集上下文输出退化。`runRgPass` 只保留每个 chunk 末尾的不完整行，不再反复切分累积缓冲。未使用的 `buildEncodingGroups` 与 `globDirPrefix` 已删除。

| 工作负载（中位数 ms） | 改动前 `05675c0` | 改动后 | 提速 |
| --- | ---: | ---: | ---: |
| 60 文件，字面量，context 0，冷分类器 | 985 | 271 | 3.6× |
| 60 文件，正则，context 3，冷分类器 | 885 | 272 | 3.3× |
| 60 文件，字面量，context 0，热分类器 | 249 | 104 | 2.4× |
| 60 文件，正则，context 0，热分类器 | 193 | 122 | 1.6× |
| 7 MB 文件，深处单命中，context 5 | 146 | 100 | 1.5× |
| 密集探针：3 文件 × 96 命中，limit 289，context 64 | 48.5 | 49.7 | — |

剩余的冷缓存成本是每个命中文件一次 decode+encode 往返，这是 `read` 与 `edit` 所依赖的精确往返保证的代价。输出逐字节不变：密集、中文路径、裸 CR 与 UTF-16 BOM 回归均未改动。原始样本：`test/perf/results/windows-grep-hits.json`；设置 `CHARSET_HITS_TIMINGS=<json 路径>` 后运行 `npx --no-install vitest run test/perf/grep-hits.test.ts` 复现。

### 10 MiB 压力诊断

计划书将 10 MiB 列为诊断而非目标。在 Windows 11 / Node 24.18.0 / Pi 1.4.0 上设置 `CHARSET_BENCH_SIZES=10240`，每格均字节精确、零失败：UTF-8 p50 415 ms（1 处）与 461 ms（20 处），GBK 879 / 903 ms，GB18030 808 / 849 ms，UTF-16LE 266 / 284 ms。分阶段探针将超线性增长归因于宿主的 `generateDiffString`：它在 pi-charset 截断显示之前对整文件做 Myers diff，10 MiB 时传统编码要 357–409 ms，而 1 MiB 时为 15–34 ms；原生宿主 `edit` 同样要付这笔开销。pi-charset 自身的解码与编码阶段约每 10 倍大小增长 12 倍（`test/perf/results/windows-stress-10mib.json`）。对超大文件，按计划范围对 diff 开窗是剩下的优化途径；要满足 1 MiB 预算并不需要它。

### 写入路径一致性

`atomicReplace` 现在拒绝硬链接数大于 1 的目标文件，与 `edit` 路径通过 `assertEditableFile` 已有的行为一致。临时文件 rename 会让写入路径指向新 inode，其他路径名则悄悄留在旧内容上。`write` 与 `edit` 均带原因拒绝并保持所有路径名不变；`test/regressions.test.ts` 在两个平台上覆盖 `write`。

### 托管计时运行

`.github/workflows/bench.yml` 按需（`workflow_dispatch`，带 `os`、`filter`、`runs` 输入）在 `ubuntu-latest` 与 `windows-latest` 上运行全部计时探针。`6c6f1a0` 上的运行 47376712153 使用 4 vCPU runner、Node 24.22.3、ripgrep 15.1.0 / 16.0.0。36 场景编辑基准以基线/候选/候选/基线顺序对照 `bed85e5`，每格 32 次（每侧 60 个热样本）。runner 计时是对本机 Windows 数字的交叉验证，不是延迟保证。

| 1 MiB p50 ms，改动前 → 后 | Ubuntu | 托管 Windows |
| --- | ---: | ---: |
| UTF-8，1 / 5 / 20 处 | 53→42、80→42、176→45 | 78→64、100→65、193→69 |
| GBK，1 / 5 / 20 处 | 132→68、153→70、260→77 | 166→92、176→93、276→97 |
| GB18030，1 / 5 / 20 处 | 145→71、162→72、271→75 | 174→95、182→96、276→98 |
| UTF-16LE，1 / 5 / 20 处 | 39→22、52→23、108→27 | 61→43、73→47、128→47 |

两个 runner：两侧零失败，36 格中 34 格在 +20% p95 预算内，峰值 RSS 持平或更低（每侧第二轮：Ubuntu 568→540 MiB，Windows 499→473 MiB）。超线的两格都是中位数反而更好的 10 KiB 操作。针对性复测（运行 47379722842，每格 122 次、每侧 240 个热样本）把 Windows 三格全部拉回预算内（+8.0%、−38.7%、−25.9%）。Ubuntu 上中位数持平或更好（UTF-8 1.98 对 2.04 ms，GBK 2.40 对 2.99，GB18030 2.23 对 3.14），但两条 p95 尾部在 2–3 ms 的操作上仍高 1.4 ms 和 2.9 ms；分阶段探针显示共享磁盘会给两侧都带来 40–50 ms 的提交阶段尖峰，而候选版每次编辑为快照和守卫多发出几次 `lstat`/`fstat`。两组结果均保留：`test/perf/results/hosted-<os>-bench.json` 与 `hosted-<os>-retest.json`。

同一次运行的搜索探针。Ubuntu：60 个 GBK 文件的首次搜索 207–210 ms，热态 44–54 ms（Linux 上冷分类成本同样是 4–5 倍），7 MB 文件深处单命中 141 ms，密集上下文 5–25 ms，错趟正则首次 35 ms / 热态 17 ms，2048 文件目录树字面量 14 / 12 ms、正则 35 / 36 ms，仓库样本 grep 17.5 / 5.7 ms、read 3.6 ms、edit 6.1 ms。托管 Windows：冷态 262–300 ms 对热态 99–140 ms，深处单命中 170 ms，密集 45–74 ms，目录树字面量 74 / 73 ms、正则 225 / 218 ms。Linux 正是计划书所说的快速回归环境；Windows 数字与本机 Altior 数据在 runner 噪声内一致。

**第二次托管运行**（`aa5c30b` 上的 [47458909915](https://github.com/ethan-blue/pi-charset/actions/runs/47458909915)，审计轮次之后；原始样本在 `test/perf/results/hosted-<os>-bench-round2.json`）。编辑基准在两个 runner 上均为 36 格中 0 格超出 +20% p95 预算，零失败：快照里的判定复用去掉了多余的候选往返，之前的 10 KiB 尾部随之消失。GBK 1 MiB 20 处编辑：Ubuntu 308 → 91 ms，托管 Windows 344 → 115 ms。Ubuntu 读取探针：传统编码文件冷缓存 12.9 ms，16 个 GBK 兄弟中的 ASCII 文件冷缓存 28.9 ms、目录缓存命中 0.75 ms，读取加一次编辑 52 ms；托管 Windows 为 14.8 / 38.3 / 1.8 / 60 ms。60 个 GBK 文件中的标识符搜索，冷分类器：Ubuntu 11 ms、Windows 58 ms，这就是 ripgrep 的扫描时间。2048 文件目录树上限为 1 的正则查询只启动一个 rg 子进程：Ubuntu 10 ms、Windows 81 ms，而第一次运行里三个子进程约 380–400 ms。

**第三次托管运行**（`ab27a68` 上的 [47492422939](https://github.com/ethan-blue/pi-charset/actions/runs/47492422939)，可靠性轮次之后；`hosted-<os>-bench-round3.json`）。家族判定给每个命中文件增加五次 8 KB 样本解码，编辑路径不受影响：GBK 1 MiB 20 处编辑 Ubuntu 244 → 74 ms，托管 Windows 271 → 97 ms；Ubuntu 36 格 0 超预算，Windows 1 格（`GB18030:100:1` +25%，该格在第一轮的针对性复测中为 −26%）。读取探针冷缓存 11 ms，目录缓存命中 0.3 / 1.4 ms；标识符搜索 Ubuntu 7 ms、Windows 46 ms；60 文件冷字面量搜索 246 / 318 ms，第二轮为 258 / 358 ms，多出的解码在 runner 噪声之内。

## 高密度 grep 交接 · 2026-12-02

注册 grep 回归生成三个中文名 C 文件，分别采用 UTF-8、GBK、GB18030，各有连续 96 个有效命中，使用 CRLF，末行无换行。六组（limit，context）为 (1,1)、(95,0)、(96,1)、(97,2)、(289,0)、(289,64)。独立生成预期上下文块，逐项核对完整输出、路径、行号、顺序、相邻命中的交叠上下文和截断信息。已有逐字节分块回归继续运行。

context=64 时，288 个命中展开为 867,795 字节，宿主保留其中 51,171 字节。格式化器现在最多拼接 51,200 字节预算内的内容和首条超限记录；后续行继续计数，确保截断元数据准确。本次验证了拼接文本的上界，进程峰值内存尚未实测。

`test/perf/results/windows-dense-search.json` 包含 Pi 1.4.0 两轮基线 a1/a2 和两轮修改后 b1/b2，每轮六遍。第零遍为新测试进程首遍，操作系统缓存未清空。高上下文首次观察值前后分别为 52.51/51.79 和 53.93/52.34 ms。各轮其余五遍的热态中位数，入口总耗时由 47.28/47.98 变为 52.29/51.27 ms，子进程生命周期由 33.71/34.83 变为 34.70/34.83 ms，stdout 回调由 9.80/9.58 变为 10.27/10.08 ms，关闭后处理由 8.88/9.74 变为 10.88/11.13 ms。回调与子进程耗时有重叠。修改后 context=0 时总耗时 45.13/43.25 ms，关闭后处理 3.91/4.06 ms。大上下文热态每次读取三个夹具文件共五次；读耗时含 I/O，探测与解码尚未单独计时。

在仓库根目录执行即可重新生成夹具和测量数据：

```powershell
$env:CHARSET_DENSE_TIMINGS = Join-Path $env:TEMP 'dense-search.json'
npx --no-install vitest run test/host-integration.test.ts -t "checks dense grep"
Remove-Item Env:CHARSET_DENSE_TIMINGS
```

Windows 上 Pi 0.84.0、1.4.0、1.7.0 分别通过 verify，各 318 项通过、6 项跳过。最终拼接字符串规模断言也已在工作副本通过。后续仅在代表性负载出现延迟问题时，分析首条超限记录之后的字节计数开销，同时保留精确元数据。生产样本与付费模型对照仍待授权。

## 本地交接 · 2026-12-02

从[历史原方案](EDITING-PLAN.md)进入，再按下文查阅实测结果。最终工作树的 0.1.5-rc.1 源码已在 Windows 分别通过 Pi 0.84.0、1.4.0、1.7.0 全部门槛。每个宿主均通过类型检查、316 项测试（跳过 6 项）以及覆盖 25 份 Markdown 的打包检查。测试会核对实际加载的宿主版本。下文的性能数据来自 Pi 1.4.0。

新增中文路径跨块回归：通过注册的 grep 运行真实 rg，将其 JSON 输出逐字节交给现有流式解码器，覆盖文件名与命中正文中“控”的两个内部分界。断言完整输出为 `控制.c:2: 控制 NEEDLE`。复现命令为 `npx --no-install vitest run test/host-integration.test.ts -t "keeps Chinese grep"`。本轮只补测试，在 Windows Pi 1.4.0 上通过 317 项、跳过 6 项；上列三宿主数字为新增用例前的验收结果。

1. 先执行 `git status --short --branch` 和 `git diff --check`。复制工作区候选版时，包含新增源码和测试。
2. 正常验收运行 `npm run verify`。在已有依赖缓存的 Altior 上，从仓库根目录运行下方 PowerShell，即可在新建的本地临时副本内离线复验三个宿主。
3. 性能复现按下文各场景命令执行，夹具由测试现场生成。八轮逐次毫秒数据保存在 `test/perf/results/windows-search.json`。lookup 是 256 文件场景，tree 是 2,048 文件的进程收尾对比（a 为修复前、b 为修复后），content 是相同 rg 命令的配对回放。每个数组首项为首次观测。
4. 普通字面量搜索、文件名查找、有效命中上限、进程收尾和低命中多编码正则均已收口。仅在可复现的正确性失败，或有代表性的高命中、大上下文语料测出扩展侧显著开销时重开。真实生产样本与付费模型对照仍待验证。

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

## 编辑引擎

[历史方案](EDITING-PLAN.md)记录了设计时的判断和验收条件。候选版 0.1.5-rc.1 已在 Windows 上完成编辑验收。搜索改动前，Pi 0.84.0、1.4.0、1.7.0 各通过 312 项、跳过 4 项。原生共享锁与合成 GBK/CRLF 用例通过，本机 Pi 1.7.0 离线加载工作副本成功。按基线、候选、候选、基线顺序实测，每版本每场景合并 60 个热样本，36 组编辑均满足 p95 增幅不超过 20% 的门槛。最高增幅对应 12.27 至 12.97 ms。真实生产样本与付费模型对照仍待验证。

本轮搜索改动后，工作副本通过类型检查、313 项测试（4 项跳过）及发布检查。发布检查覆盖 25 份 Markdown 文档和打包产物。

## 搜索

Pi 通过 `createEncodingGrepDefinition` 注册内容搜索工具 `grep`。扩展定位 ripgrep，按配置运行各编码轮次，结合文件分类核实命中，再输出上下文及截断提示。找不到 ripgrep 或搜索路径时委托 Pi 内置 grep。按文件名查找沿用宿主工具。

本轮优化针对错误编码轮次出现的正则命中。原逻辑最终会拒绝这类命中，但此前会读取、解码并切分整个文件。将已有的正则判断提前后，同一查询中首次遇到此类文件即可省去这三步。字面量的原文复核、文件分类与后续编码轮次均保留。

| Windows 测量 | 首次查询（ms） | 热态 p50（ms） | 热态 p95（ms） | 热态范围（ms） |
| --- | ---: | ---: | ---: | ---: |
| 优化前 | 425.9 | 364.5 | 378.5 | 351.7–378.5 |
| 优化后 | 116.5 | 81.1 | 96.8 | 76.4–96.8 |
| 优化后复测 | 120.0 | 82.1 | 99.6 | 77.9–99.6 |

同一台 Windows 电脑、Node 24.18.0。每个进程生成 32 个 UTF-8 文件，每个含 90,000 行 CRLF 填充和一个标记，另生成一个含真实匹配行的 GBK 文件。正则刻意使 UTF-8 文件在错误编码轮次产生候选。首次查询清空扩展缓存，操作系统磁盘缓存未控制。每轮随后执行 15 次热查询；按最近秩算法，15 个样本的 p95 为最大值。计时覆盖注册工具的执行入口、rg 启动和输出格式化。普通单轮字面量查询和文件名查找尚无本轮计时数据。

复现时将 `CHARSET_GREP_TIMINGS` 设为新的 JSON 输出路径，运行 `npx --no-install vitest run test/perf/grep-mismatched-pass.test.ts`。数组首项为首次查询，其余为热查询，单位为毫秒。未设置变量时以小语料回归，断言输出上下文、行号、匹配上限和 GBK 原始字节。

<details>
<summary>逐次查询耗时（ms）</summary>

```json
{"before":[425.88,378.46,376.62,358.51,355.17,370.2,363.7,359.76,356.72,369.15,364.53,378.37,351.67,353.49,371.49,365.76],"after":[116.5,79.98,78.58,76.8,76.35,79.04,79.75,81.77,78.98,81.6,96.76,81.06,85.32,88.16,91.26,89.57],"after2":[119.98,80.68,99.58,78.74,80.4,82.14,77.87,80.14,80.26,82.44,82.08,84.92,87.99,99.02,87.07,81.64]}
```

</details>

## 搜索上限与常用查找

GBK 字符“丂”的第二个字节是十六进制 40，与 ASCII 的 @ 相同。夹具前两行含“丂”，第 3、4 行才有真正的 @。旧版注册的 grep 在 limit=1 时返回零项。修复后逐条验证并去重，凑足有效结果即停止 rg，解码行缓存最多保留一个文件。回归覆盖上限 1、2、CRLF 上下文、源文件字节，以及 GBK、UTF-8 和 ASCII 混合搜索的排序和去重。Windows Pi 1.4.0 常规验证通过 314 项，跳过 5 项；另行启用的计时测试也通过。

同机生成 256 个 CRLF 文件，GBK 和 UTF-8 各半。每种工具各有一个目标。两轮测量均交替调用扩展 grep 和 Pi 内置 find，每个入口各做首次查询一次、热查询 20 次；每次都核对路径，grep 还核对第 2 行正文。未控制系统文件缓存；首次调用可能包含工具发现。热态分位数按最近秩计算。

| 入口 | 两轮首次（ms） | 两轮热态 p50（ms） | 两轮热态 p95（ms） |
| --- | --- | --- | --- |
| 扩展 grep，字面量 NEEDLE | 88.4 / 93.9 | 86.6 / 88.0 | 97.1 / 108.8 |
| Pi find，文件名 needle-*.c | 189.4 / 28.1 | 24.6 / 24.0 | 28.6 / 27.3 |

```powershell
$env:CHARSET_LOOKUP_TIMINGS = Join-Path $env:TEMP "pi-charset-lookup.json"
npx --no-install vitest run test/host-integration.test.ts -t "measures literal"
Remove-Item Env:CHARSET_LOOKUP_TIMINGS
npx --no-install vitest run test/host-integration.test.ts -t "counts only verified"
```

## 大目录树与子进程收尾

Altior 实机（Windows、Node 24.18.0、Pi 1.4.0）生成 2,048 个 CRLF 文件，GBK 与 UTF-8 各半，分布在三级目录的 32 个模块中。另有一个被忽略的文件，同时匹配内容和文件名。每次查询都只返回可见目标，grep 还核对第 2 行。四轮各启动独立测试进程，各入口每轮一次首次查询、十次热查询，未控制操作系统缓存。

修复前两次 limit=1 回归都在 rg 发出 close 事件前返回（1 个子进程，0 个已关闭）；修复后两次均为 1 个已关闭。达到有效命中上限后，扩展停止处理后续输出，并等待 close 事件再返回。此前 GBK 上限回归通过。Windows 常规验证通过 315 项、跳过 6 项，可选计时另行通过。

| 热态中位数（ms） | 修复前两轮 | 修复后两轮 |
| --- | --- | --- |
| 扩展字面量 grep | 152.60 / 154.96 | 151.02 / 153.10 |
| 宿主文件名 find | 26.74 / 28.62 | 27.45 / 27.94 |

修复后，grep 首次为 164.86 / 153.07 ms，find 首次为 31.64 / 29.09 ms。两轮热样本最大值分别为 171.01 / 177.66 ms 和 30.20 / 29.99 ms。整树计时使用默认上限，只有一个有效命中，测的是普通查询。上限收尾由单独的密集命中用例检验。

修复后各项独立探针的两轮热中位数（ms）：清缓存后发现 rg 为 0.23 / 0.20，rg --version 为 8.57 / 8.22，rg --files 为 18.74 / 19.77，读取、解码并切分小型 GBK 目标文件为 0.97 / 0.89，宿主 find 入口至 fd 的 spawn 事件为 4.93 / 5.21，fd --version 为 12.30 / 12.09。版本探针包含启动和退出，列举探针包含遍历和路径输出。这些范围有重叠，不能加减得出完整内容搜索各阶段耗时。普通查询没有显示稳定加速。

```powershell
$env:CHARSET_TREE_TIMINGS = Join-Path $env:TEMP "pi-charset-tree.json"
npx --no-install vitest run test/perf/search-tree.test.ts
Remove-Item Env:CHARSET_TREE_TIMINGS
```

## 内容搜索配对计时

上述大目录基准现会捕获注册 grep 每次启动子进程的实际参数，在同一棵目录树上立即使用同一可执行文件、同一组参数回放内容查找。两次独立 Windows 进程各为每种查询运行 11 对，去掉首对，下表是两轮热态中位数（ms）。直接回放均完整扫描。探针仅在测试中启用。

| 查询 | 注册 grep | 各轮子进程从 spawn 事件到 close | 各轮直接回放 | 同步输出回调 |
| --- | --- | --- | --- | --- |
| ASCII 字面量 | 153.85 / 155.17 | 148.61 / 149.73 | 139.71 / 140.72 | 2.51 / 2.69 |
| 正则 | 466.91 / 467.47 | 151+144+150 / 151+149+155 | 144+139+139 / 139+141+144 | 0.79 / 0.83 |
| 正则，上限 1 | 407.16 / 397.53 | 147+146+99 / 149+149+98 | 141+142+136 / 141+141+139 | 2.05 / 2.39 |

字面量只运行 UTF-8。配置下的正则依次运行 UTF-8、BIG5、GB18030，各产生一个原始候选；只有最后一轮与目标 GBK 文件的分类一致。上限为 1 时，最后一轮通过校验后即停止。被忽略的目标始终未计入结果。（2026-12-05 更新：有了 ASCII 行快速路径后，目标行在第一趟即被信任。搜索趟串行时这使上限为 1 的查询只剩一个 rg 子进程、同机 71 ms；搜索趟改为并行后三个子进程都会启动，第一个凑满上限的趟会停掉另外两趟，同一查询约 117 ms。同一目录树上默认上限的正则查询从 463 ms 降到 271 ms。）输出回调包含流式解析及候选校验，与子进程时段重叠。单独读取、解码并切分小文件为 0.93 / 0.91 ms；分类缓存命中未从回调中进一步拆分。系统磁盘缓存未控制，每对均先跑扩展再直接回放。

这棵树的大部分耗时来自 rg 内容扫描，当前数据不足以支持继续修改匹配器或解码缓存。若后续具有代表性的合成语料出现大量真实命中、需要上下文，且回调耗时成为主项，再重启优化。上节 PowerShell 命令可复现。Windows 常规验证通过 316 项、跳过 6 项，覆盖无效正则、调用方截止时间已到、有效结果上限和子进程关闭。

## 上下文格式化内存复核

Altior Windows，Node 24.18.0，Pi 1.4.0。脚本从固定基线或工作副本提取格式化代码，输入已解码合成行，调用已安装宿主的截断实现。每种规模按 ABBA ABBA 顺序启动八个独立进程，测量前各执行一次 GC。两种实现返回文本及元数据的摘要完全一致。仓库根目录复现命令如下。

```powershell
node test/perf/grep-format-memory.mjs
node --expose-gc test/perf/grep-format-memory.mjs bounded heavy profile
python -X utf8 test/perf/rg-memory-win.py
```

下面的中位数依次为原实现和有界实现。三个文件各 96 个命中、context=64，格式化耗时 5.8 / 7.2 ms，拼接 867,795 / 51,207 字节，两组进程的 RSS 高水位增量中位数均为零，启动阶段已达到更高水位。各 384 个命中、context=128 时，耗时 71.0 / 66.7 ms，拼接 9,089,699 / 51,230 字节，进程 RSS 高水位增量为 67.01 / 30.97 MiB。拼接时 JS 已用堆相对起点的增量分别为 8.40 / 7.18 和 50.70 / 2.40 MiB。堆、external、arrayBuffers 均为时点采样，受 GC 影响，无法可靠归因外部缓冲区变化。另行运行的 rg 各编码进程观测到的峰值工作集为 7.55–8.04 MiB。

短 CPU 剖析中匿名帧占 129 个采样点，appendLine 占 13 个，可能含 JIT 内联。该数据不足以将上轮入口延迟差额归因于精确计数，保留现有实现。后续在代表性负载的多次剖析能定位具体开销时再优化。Windows verify 318 项通过，6 项跳过。`test/perf/results/windows-format-memory.json`、`test/perf/results/windows-format-profile.json`、`test/perf/results/windows-rg-memory.json`。


## 仓库自身样本验收

注册工具处理当前工作副本 src/version.ts、src/grep.ts 和 docs/CONFIG-GUIDE.md 的逐字节副本。独立逐行生成普通与单行上下文 grep 的完整预期输出，核对行号、顺序、重复命中及 .ignore 排除的同样命中文件；Markdown 标题命中第一行。Pi 原生 find 恰好返回两个预期 TS 路径，按成员核对，未要求宿主遍历顺序。read 与归一化文本一致。隔离副本的一处注释编辑得到预期字节，重复旧编辑被拒且字节未变，反向编辑恢复原字节。三个来源文件都通过前后逐字节比对。

Altior Windows、Pi 1.4.0 单独运行一次，普通 grep 52.73 ms、上下文 grep 34.62 ms、原生 find 23.88 ms、Markdown grep 27.14 ms、read 6.66 ms、edit 16.20 ms。顺序执行的单次耗时仅供复现参考。完整 verify 通过 319 项、跳过 6 项，包含合成多编码 C 回归。Git 未列出已跟踪的 C 文件；生产 C 和模型对照仍未验证。

```powershell
$env:CHARSET_SELF_TIMINGS='1'
npx --no-install vitest run test/host-integration.test.ts -t 'isolated repository samples'
Remove-Item Env:CHARSET_SELF_TIMINGS
```
