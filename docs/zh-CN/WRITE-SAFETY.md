# 写入、删除、锁与回滚安全规范

本文档定义 `pi-charset` 所有修改路径（`write`、`edit`、`apply_patch`、`normalize_eol`、`auto_fix_eol`、`convert`、`undo`）的精确安全边界与信任模型。

## 1. 跨进程协作文件锁（`src/file-lock.ts`）

所有写路径均通过 `withCooperativeFileLocks` 按规范化目标路径串行化：

- **规范化锁键**：通过 `realpath` 解析最深已存在祖先目录并拼接剩余路径段，在 Windows 上统一大小写与路径分隔符，确保相对别名、大小写差异与目录符号链接映射到同一把锁。
- **按用户隔离的锁根与实时校验**：锁路径位于当前用户临时目录下 `<lockRoot>/<sha256(key)>.lock`（可通过 `PI_CHARSET_LOCK_DIR` 覆盖用于测试隔离）。仅缓存锁根目录创建，每次加锁前仍实时核对锁根目录的类型、属主与权限。
- **与 `v0.1.11` 互操作的单文件 `wx` 占有**：通过 `open(claimPath, "wx", 0o600)` 争用与正式 `v0.1.11` 目录锁完全相同的 `<lockRoot>/<hash>.lock` 目录项，升级过渡期新旧进程严格互斥；写入 `{pid, token, createdAt}` 后采集 64 位 `BigInt` `(dev, ino)`，并在**进入业务回调前关闭文件描述符**，避免批量操作长期持有 FD。
- **绝不按时间盲目抢锁**：等待方在超时（默认 10 秒，可通过 `PI_CHARSET_LOCK_TIMEOUT_MS` 调整）后返回 `LOCK_BUSY`（`outcome: "not_applied"`），绝不因存在时间较长而强行删除。
- **完整字节 + 64 位身份校验释放**：释放前同时校验完整 `ownerBytes` 与精确 64 位 `BigInt` `(dev, ino)`，被替换的同内容 inode 绝不误删；意外清理失败保留现场并报告 `LOCK_INVARIANT_FAILED`（`outcome: "uncertain"`）。
- **无死锁有序加锁**：多文件操作（`apply_patch`、`undoBatch`）按严格字典序一次性加锁；通过 `AsyncLocalStorage` 维护持锁栈，禁止递归重入或逆序嵌套加锁（触发 `LOCK_INVARIANT_FAILED`）。

### 明确的信任边界

该锁串行化**同一操作系统用户、共用同一稳定私有锁根的协作 `pi-charset` 进程**（Pi、Codex、Antigravity、Claude Code、Cursor 或 CLI；与正式 `v0.1.11` 目录锁互操作，不含无锁 `v0.1.10`）。它**不能**阻止非协作外部编辑器（如记事本、IDE、`git checkout`）的并发写入，也不提供跨文件崩溃原子事务或未经实测的断电目录重命名证明；针对非协作写入者与会话切换：

- 落盘前字节复核、每次 `rename` 提交前的同步会话 epoch 检查（已提交的 `rename` 绝不误报 `not_applied`）与 Gate 2 写后校验共同检测并发干扰与失效会话写入。
- 无变更快速返回（`applied: false, changed: false, verified: true, committed: false`）仅在全部版本、Gate 1/3、权限、身份、取消与会话检查通过且文件已存在时生效，保持原 `mtime`/`ino` 且不占撤销日志；它不为外部先前的写入补做刷盘持久性屏障。
- Gate 2 不一致时绝不盲目覆盖外部修改，而是保留磁盘现状并抛出 `WRITE_VERIFY_FAILED`（`applied: true, verified: false, outcome: "uncertain"`）。

## 2. 非普通文件拦截与删除前二次复核

- `writeEncodedLocked` 与 `atomicReplace` 在读取或替换前检查 `lstat`，拒绝所有非普通文件（符号链接、目录、FIFO 管道、Socket、块/字符设备）及多硬链接文件，且不伪造撤销日志。
- 所有 `unlink` 路径（`apply_patch` Delete、`apply_patch` Move 删源文件、`undo` 删除新建文件）在删除前均执行 `assertSafeRegularFileForDelete`，重新验证：
  1. 目标仍为普通单链接可写文件（`isFile() && !isSymbolicLink() && nlink === 1 && (mode & 0o222) !== 0` 且 `access(..., W_OK)` 通过）；
  2. 记录的 `(dev, ino)` 文件身份未变；
  3. 当前磁盘字节与预检快照完全一致。
- `src/journal.ts` 在写入后记录 `afterIdentity`（`dev/ino`）。链式撤销通过原子重命名恢复文件时，会自动将前一条匹配日志的 `afterIdentity` 更新为新 inode，保证连续撤销正常工作的同时，仍能拦截外部“删后重建同内容文件”的替换攻击。

## 3. 多文件部分提交的不确定态报告

POSIX 与 NTFS 均不提供跨多个文件的硬件级原子事务。当 `apply_patch`、`auto_fix_eol` 或 `undoBatch` 在**至少 1 个文件已落盘后**发生错误或取消：

- 返回结构化 `CharsetFault` / `UndoResult.fault`，明确标注 `applied: true`、`verified: false`、`committed: false`、`outcome: "uncertain"`、`completedCount` 与 `batchId`。
- 尚未撤销的日志条目保持完整，便于调用方核对磁盘状态后继续处理。

## 4. MCP 协议与安装器安全

- **MCP 协议与多 Agent 并发版本绑定**：
  - **取消与准入控制**：`startMcpStdioServer` 在入队瞬间即登记 `AbortController`（永不取消 `initialize`），将 `signal` 透传到所有写/改/维护/撤销路径；拒绝重复活跃请求 ID（`-32600`）且不覆盖原请求取消权；按 batch 成员数（`<= 64`）与总字节数（`<= 32 MiB`）限流，超限通知零响应。
  - **按调用方隔离的读回执与多文件 `expectedVersions`**：`charset_read` 返回结构化 `readReceipt`（`{ path, version, callerId? }`）并在 `ReadScope.callerBaselines` 中按 `callerId` 独立维护基线，确保共享同一 MCP 进程的另一逻辑 Agent 写入后不会静默刷新当前调用方的基线；`charset_apply_patch` 支持逐文件 `expectedVersions`（SHA-1 或 `"absent"`）与 `callerId`，在预检阶段全量校验，任一冲突零文件改动。
  - **三态路由判定（`src/routing.ts`）**：`evaluateEncodingRoute` 基于完整文件字节与项目规则返回 `native_safe`、`protected_required` 或 `insufficient_evidence`（绝不做定长前缀嗅探），确保 4 KiB/64 KiB ASCII 前缀 + GBK 尾注释、`preferSourceOverUtf8` 下的 `0xC2 0xA9` 双重合法序列，以及 GBK/CRLF 仓库中的纯 ASCII/空/新建文件均稳定走受保护路径。
  - **CLI 失败关闭与 `doctor` 三层防护拆分**：`pi-charset check` 遇到不可读或缺失路径时记录 `READ_FAILED`（`unchecked: true`）并以退出码 `1` 失败关闭；`pi-charset doctor` 检测 AGY 项目级 `.agents` 配置覆盖并拆分输出 `protectionLayers`（`mcpRegistered`、`mcpHandshakeVerified`、`gitPreCommitEnforced`、`nativeToolGuard: "not_enforced_by_mcp"`）。
  - **工具注解准确性**：写/改/补丁/修复工具均声明 `destructiveHint: true`；只读工具声明 `readOnlyHint: true, destructiveHint: false`。
- **宿主安装器（`src/setup/adapters.ts`）**：
  - JSON 配置合并仅更新 `command`/`args`，完整保留未知字段（`env`/`cwd`/`timeout`/权限/附加参数），拒绝畸形或远程 URL 配置项。
  - Codex TOML 外科式更新仅修改 `command`/`args`，默认继承宿主审批策略（不再自动注入 `default_tools_approval_mode = "approve"`），正确跳过三引号多行字符串并尊重 `CODEX_HOME`，拒绝重复/内联/点号键/远程 URL 写法。
  - **托管宿主路由规则（`src/setup/adapters.ts`）**：`pi-charset setup` 默认向已检测到的宿主指令文件（`~/.codex*/AGENTS.md`、`~/.claude/CLAUDE.md`、`~/.gemini/GEMINI.md`，可用 `--no-rules` 跳过）幂等写入带起止标记的规则块（`<!-- pi-charset:rules:start/end -->`），完整保留用户既有规则、原 CRLF/LF 换行与多 `.codex_*` 符号链接；遇到畸形半残标记拒绝修改，`--uninstall` 仅移除受管块，`--rollback` 校验安装后 SHA-256 绝不覆盖人工修改。`pi-charset doctor` 同步输出 `hostRules` 与 `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients`。
  - 回滚前校验安装后指纹（JSON 条目 SHA-256 / Codex 文件 SHA-256 / 规则文件 SHA-256），若安装后文件被人工修改则拒绝覆盖。
