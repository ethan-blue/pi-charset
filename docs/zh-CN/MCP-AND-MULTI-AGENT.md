# 多工具协同与同源 MCP（`pi-charset-mcp`）指南

[English](../MCP-AND-MULTI-AGENT.md) | 简体中文

当团队需要在 **Pi**、**Codex**、**Antigravity（反重力）** 或 **Claude Code** 之间并行协作开发永久保留 GBK 的老工程（如嵌入式 C/H 固件或传统 Java 项目）时，给不同客户端拼凑第三方编码插件极易因判定规则与换行符策略差异导致互相踩坏文件。

`pi-charset` 提供**一套共享内核 + 双形态接入 + 一道 Git 提交硬门禁**，全部读取仓库根目录的同一份 `.pi-charset.json`：

1. **Pi 原生扩展（`src/index.ts`）**：进程内直连内核，零额外协议开销，并带有 `shellGuard` 实时防绕过拦截。
2. **同源 Stdio MCP 服务（`pi-charset-mcp`）**：将同一套确定性字节分类、三道写入安全门、SHA-1 读基线、Windows 原子临时文件重试、四种编辑模式、多文件 `apply_patch`、多编码 `grep`、受控换行/转码修复与会话撤销暴露给 **Codex**、**Antigravity**、**Claude Code**、**Cursor** —— **零外部 MCP SDK 依赖、无需安装 Pi 即可独立运行**。
3. **Git Pre-Commit 编码质检钩子（`pi-charset install-hook`）**：即便某个 Agent 在复杂任务中偶发绕过工具通过 Shell 改了文件，损坏字节、混合 CRLF/LF 或编码漂移也永远无法进入主干分支。

---

## 1. 一键接入（无需任何 `.pi-charset.json` 文件）

**仓库里完全不需要放 `.pi-charset.json` 文件。** `pi-charset-mcp` 默认零配置自适应开箱即用（字节判定 + 向上 3 层兄弟文件推断 + 自动继承 `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` + 多家族 CJK 搜索）。

如果你希望为纯 GBK 老工程锁定默认编码/行尾且**不想在仓库里新建 JSON 文件**，直接通过启动参数（`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`）或 `PI_CHARSET_*` 环境变量传入即可。

一键打印安装命令或配置片段：

```bash
npx pi-charset mcp-config --client codex
npx pi-charset mcp-config --client codex --encoding GBK --eol CRLF --prefer-legacy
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
| `charset_read` | 编码安全读取，支持 `outline` 大纲、`ranges` 多区间切片、`offset`/`limit`、`hashlines` 锚点并记录 SHA-1 基线 |
| `charset_write` | 经三道写安全门、Windows 原子重试替换、SHA-1 冲突校验与撤销日志安全写盘 |
| `charset_edit` | 精确编辑，支持 `edits`（搜索替换）、`hashlines`、`patch` 与 `wholeFile`，改后回传新锚点 |
| `charset_apply_patch` | 多文件全有或全无预检与有序加锁原子补丁（Codex `*** Begin Patch` / Aider / unified diff），支持整批撤销 |
| `charset_grep` | 多编码 ripgrep（`UTF-8`、`GB18030`、`GBK`、`Big5`、`Shift_JIS`、`EUC-KR`、`EUC-JP`、`UTF-16`），支持 `filesOnly` 与 `hashlines` |
| `charset_check` | 只读诊断：传 `path` 输出完整规则决策链；不传 `path` 执行工作区体检 |
| `charset_fix` | 受控维护：`normalize_eol`（统一换行）、`auto_fix_eol`（批量修复混合换行）、`convert`（闸门预检转码）与 `undo`（撤销），彻底避免 AI 动用 PowerShell/Python 绕过 |

---

## 3. 极短 GBK 头文件防 UTF-8 偶发碰撞（`preferSourceOverUtf8`）

对于只含寥寥几个汉字的无 BOM 极短 `.h` 头文件，极少数 GBK 字节序列恰好也满足合法 UTF-8 语法（例如 6 字节 GBK `"涓浗"` 同时是合法 UTF-8 `"中国"`）。在默认策略下 `isUtf8` 优先于 GBK 回环，可能叠加 `protectUtf8: true` 误判为 UTF-8。

在明确锁死 GBK 的老源码目录，建议在 `.pi-charset.json` 中显式开启 `"preferSourceOverUtf8": true`：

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
    { "pattern": "docs/**", "encoding": "UTF-8", "preferSourceOverUtf8": false, "newFileLineEnding": "LF" }
  ]
}
```

开启后：带 UTF-8 BOM 或含非 GBK 合法 UTF-8 序列的文件仍保持识别为 UTF-8，而同时满足 UTF-8 与 GBK 的无 BOM 字节将稳定按 GBK 处理。

---

## 4. 三工具并行协同与 Git 硬门禁

1. **用 `git worktree` 物理隔离多工具并行开发**：让 Pi（如主目录连 Keil 调试）、Codex 与 Antigravity 各自工作在独立 worktree 中，最后通过 Git 合并，避免频繁触发 SHA-1 读取基线冲突浪费 Token。
2. **一键安装共享的 Git Pre-Commit 编码质检钩子**（通过 `git rev-parse --git-common-dir` 自动覆盖全部 worktree）：

```bash
npx pi-charset install-hook --strict-eol
```

3. **在项目级 `AGENTS.md` / `GEMINI.md` 写明红线**：要求 Codex 与 Antigravity 读写搜索源码一律走 `pi-charset` MCP 工具（`charset_read` / `charset_edit` / `charset_apply_patch` / `charset_write` / `charset_grep` / `charset_fix`），严禁通过 PowerShell `Set-Content`、重定向、`iconv` 或 `python -c` 直接改写源码文件。
