# 多工具协同与同源 MCP（`pi-charset-mcp`）指南

[English](../MCP-AND-MULTI-AGENT.md) | 简体中文

当团队需要在 **Pi**、**Codex**、**Antigravity（反重力）** 或 **Claude Code** 之间并行协作开发永久保留 GBK 的老工程（如嵌入式 C/H 固件或传统 Java 项目）时，给不同客户端拼凑第三方编码插件极易因判定规则与换行符策略差异导致互相踩坏文件。

`pi-charset` 提供**一套共享内核 + 双形态接入 + 一道 Git 提交硬门禁**，全部读取仓库根目录的同一份 `.pi-charset.json`：

1. **Pi 原生扩展（`src/index.ts`）**：保留 Pi 内置工具名与 `shellGuard` 拦截。可用时通过 Rust 桥接执行支持的搜索和读取视图，常规读取和修改由 TypeScript 后端执行。
2. **同源 Stdio MCP 服务（`pi-charset-mcp`）**：随包发布编译后的纯标准 ESM 产物（`dist/`），在 `node_modules/pi-charset/` 安装后直接启动运行（**无外部 MCP SDK 依赖、Pi peer 依赖全部标记为可选、独立安装无需拉取 Pi**）。向 **Codex**、**Antigravity**、**Claude Code**、**Cursor** 与 **Windsurf** 暴露同一套确定性字节分类、三道写入安全门、SHA-1 读基线与请求级 `expectedVersion` 并发控制、Windows 原子重试替换、四种编辑模式、多文件 `apply_patch`、多编码 `grep`、严格字节预算视图、受控换行/转码修复与零副作用 `dryRun` 撤销。
3. **Git Pre-Commit 编码质检钩子（`pi-charset install-hook`）**：复用同一份 `dist/` 核心，直接校验 Git 暂存区 stage-0 快照（`--staged`，以 `-z` 完整支持中文及特殊文件名并感知 `.gitattributes` 与 `core.hooksPath`），在提交入库前拦住损坏字节、混合 CRLF/LF 或编码漂移。

---

## 1. 一键接入（无需任何 `.pi-charset.json` 文件）

**仓库里完全不需要放 `.pi-charset.json` 文件。** `pi-charset-mcp` 默认零配置自适应开箱即用（字节判定 + 向上 3 层兄弟文件推断 + 自动继承 `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` + 多家族 CJK 搜索）。

如果你希望为纯 GBK 老工程锁定默认编码/行尾且**不想在仓库里新建 JSON 文件**，直接通过启动参数（`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`）或 `PI_CHARSET_*` 环境变量传入即可。

推荐使用一条命令自动完成无损注册（写入永久绝对路径的 `node` + `pi-charset-mcp.mjs`，不覆盖第三方 MCP 与用户设置，并在隔离临时目录执行合成 GBK/CRLF 读写撤回自检）：

```bash
# 自动探测并注册已安装的 Codex / Antigravity / Claude / Cursor
npx pi-charset setup --dry-run
npx pi-charset setup
npx pi-charset setup --uninstall
npx pi-charset setup --rollback

# 结构化环境体检与仅限工具自有失效条目的安全修复
npx pi-charset doctor --json
npx pi-charset doctor --fix

# 纯本地脱敏故障诊断（默认零联网、零源码/路径收集；设 PI_CHARSET_DIAGNOSTICS=0 可彻底关闭）
npx pi-charset feedback list
npx pi-charset feedback preview <fingerprint>
npx pi-charset feedback issue-url <fingerprint>

# 或手动打印配置片段
npx pi-charset mcp-config --client codex
npx pi-charset mcp-config --client cursor --local
npx pi-charset mcp-config --client antigravity
npx pi-charset mcp-config --client claude
```

### Codex（一条命令装好，无需手改配置，也无需 `.pi-charset.json`）

```bash
# 零配置自适应模式
codex mcp add pi-charset -- npx -y -p pi-charset pi-charset-mcp

# 或直接用参数锁定 GBK + CRLF + 极短头文件保护（仓库里依然零 JSON 文件）
codex mcp add pi-charset -- npx -y -p pi-charset pi-charset-mcp --encoding GBK --eol CRLF --prefer-legacy
```

### Antigravity / Cursor / Windsurf

```json
{
  "mcpServers": {
    "pi-charset": {
      "command": "npx",
      "args": ["-y", "-p", "pi-charset", "pi-charset-mcp"]
    }
  }
}
```

### Claude Code

```bash
claude mcp add pi-charset -- npx -y -p pi-charset pi-charset-mcp
```

---

## 2. 暴露的 7 个同源 MCP 工具

所有工具共享同一个会话级 `ReadScope`（SHA-1 读取基线、有界撤销日志与纳秒级文件缓存）：

| 工具名 | 能力说明 |
| --- | --- |
| `charset_read` | 编码安全读取，支持 `outline` 大纲、`ranges` 多区间切片、`offset`/`limit`、`hashlines`、严格字节上限（含超长首行保护），并在 `structuredContent` 返回文件 SHA-1 `version` |
| `charset_write` | 经三道写安全门（写前 NUL 拦截、Gate 2 先于 `autoCommit`）、可选请求级 `expectedVersion`、Windows 原子重试替换与撤销日志写盘，返回结构化状态（`applied`/`verified`/`committed`/`undoId`/`version`/`encoding`/`eol`/`bytesOnDisk`） |
| `charset_edit` | 精确编辑，支持 `edits`（搜索替换）、`hashlines`、`patch` 与 `wholeFile`，支持请求级 `expectedVersion` 并回传新锚点与结构化状态 |
| `charset_apply_patch` | 多文件预检与有序加锁补丁（Codex `*** Begin Patch` / Aider / unified diff），Move 删源前复核防丢外部修改，支持整批撤销 |
| `charset_grep` | 多编码 ripgrep（`UTF-8`、`GB18030`、`GBK`、`Big5`、`Shift_JIS`、`EUC-KR`、`EUC-JP`、`UTF-16`），支持 `filesOnly` 与 `hashlines`，显式传播正则/执行失败（不再伪装成无命中） |
| `charset_check` | 只读诊断：传 `path` 输出完整规则决策链；不传 `path` 执行工作区体检 |
| `charset_fix` | 受控维护：`normalize_eol`、`auto_fix_eol`、`convert` 与 `undo`（`dryRun: true` 严格零副作用预览），彻底避免 AI 动用 PowerShell/Python 绕过 |

`charset_read` 和 `charset_grep` 同时在标准 MCP 文本块和 `structuredContent.text` 返回显示文本。优先使用结构化结果的客户端也能看到源码和命中行。编辑文件时，把读取返回的 `version` 传给 `expectedVersion`。

要一次搜索多个精确字面量，用 `patterns` 传入最多 16 个字符串，替代 `pattern`。同一行命中多个字面量时只返回一次。分页从 `page: {}` 开始，`limit` 最大为 100。继续查询时，把返回的 `nextCursor` 传给 `page`，并沿用原查询、搜索范围和选项。分页按相对路径和行号排序，要求 `context: 0`，并返回命中行。游标继续执行实时查询，工作区变化可能影响后续页。

多文件补丁先预检，再逐文件原子替换。如果后续操作失败，已经应用的操作可能留在磁盘上。请查看每项操作的结果，并在返回批量撤销记录时使用它。

---

## 3. 明确三类编码政策与 `--prefer-legacy`（`preferSourceOverUtf8`）适用范围

配置编码规则时，请区分三种不同语义：

- **保留（Preserve）**：已有文件默认维持原始编码、BOM 与换行符（`protectUtf8: true` 保护已有 UTF-8 文件）。
- **默认（Default）**：`--encoding` / `sourceEncoding` 与 `--eol` / `newFileLineEnding` 决定新建文件、纯 ASCII 文件以及无明显字节证据时的默认落盘策略。
- **强制（Force）**：在 `.pi-charset.json` 中为特定目录/文件配置 `"force": true`（单字节代码页如 `windows-1252` 必须显式强制）。

> **在混合编码仓库请谨慎限定 `--prefer-legacy` / `preferSourceOverUtf8` 的范围**：只要一段无 BOM 的 UTF-8 文本字节恰好也能按 GBK 无损往返（例如 UTF-8 的 `# 你好` 在 GBK 下也是合法字节 `# 浣犲ソ`），`preferSourceOverUtf8: true` 就会按 GBK 裁决。对于同时存在老 GBK `.c`/`.h` 与 UTF-8 Markdown/JSON 文档的混合仓库，建议通过 `.pi-charset.json` 的 `overrides` 仅对旧源码目录启用 `preferSourceOverUtf8: true`，并将 `docs/**`、`*.md`、`*.json` 显式保留为 UTF-8，而不是全局传入 `--prefer-legacy`。

```jsonc
{
  "$schema": "./node_modules/pi-charset/schema/pi-charset.schema.json",
  "sourceEncoding": "GBK",
  "writeEncoding": "GBK",
  "protectUtf8": true,
  "preferSourceOverUtf8": true,
  "transcodeBash": "auto",
  "newFileLineEnding": "CRLF",
  "overrides": [
    { "pattern": "docs/**", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" },
    { "pattern": "*.{md,json}", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" }
  ]
}
```

---

## 4. 三工具并行协同边界与 Git 硬门禁

明确每一层机制的精确保证范围：

- **请求级 `expectedVersion`**：将 `charset_read` 返回的 SHA-1 `version`（或新建断言 `"absent"`）传给 `charset_write` / `charset_edit`。即便多个逻辑 Agent 共享同一个 MCP 进程，过期写者也会被 `[STALE_VERSION; not_applied]` 拦下，不会静默覆盖另一方的改动。
- **原子临时文件替换 + 进程内路径锁**：防止读到半截文件并串行化同进程写操作，但不等同于跨任意外部编辑器进程的全局互斥锁。
- **用 `git worktree` 物理隔离多工具并行开发**：让 Pi（如主目录连 Keil 调试）、Codex 与 Antigravity 各自工作在独立 worktree 中，最后通过 Git 合并。
- **一键安装共享的 Git Pre-Commit 编码质检钩子**（自动识别 `core.hooksPath`，未设置时通过 `git rev-parse --git-common-dir` 覆盖全部 worktree）：

```bash
npx pi-charset install-hook --strict-eol
```

- **在项目级 `AGENTS.md` / `GEMINI.md` 写明红线**：MCP `instructions` 仅用于引导模型工具选择，不能自动禁用宿主原生文件工具；请配合项目规则与 Git `pre-commit` 钩子形成闭环防线。
