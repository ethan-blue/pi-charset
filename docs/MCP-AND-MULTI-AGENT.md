# Multi-Agent Collaboration & Same-Core MCP (`pi-charset-mcp`)

English | [简体中文](./zh-CN/MCP-AND-MULTI-AGENT.md)

When a team maintains a permanent legacy-encoded codebase (such as GBK embedded C/H firmware or legacy Java) across **Pi**, **Codex**, **Antigravity**, and **Claude Code**, mixing different third-party encoding tools causes subtle rule drift and silent corruption.

`pi-charset` solves this with **one shared core, two runtime form factors, and one Git commit gate** reading the same repository `.pi-charset.json`:

1. **Native Pi Extension (`src/index.ts`)**: Runs in-process with zero MCP overhead and full `shellGuard` interception.
2. **Same-Core Stdio MCP Server (`pi-charset-mcp`)**: Exposes the exact same deterministic byte classifier, Gate 1/2/3 write protection, SHA-1 read baselines, Windows atomic retry replacement, 4 edit modes, multi-file `apply_patch`, multi-encoding `grep`, controlled EOL/encoding repair, and session undo to **Codex**, **Antigravity**, **Claude Code**, and **Cursor** — with **zero external MCP SDK dependencies** and **no Pi installation required**.
3. **Git Pre-Commit Encoding Gate (`pi-charset install-hook`)**: Blocks any commit that introduces damaged bytes, mixed CRLF/LF, or encoding drift even if an agent bypasses tools via shell commands.

---

## 1. Quick MCP Setup (Zero `.pi-charset.json` Required)

**No `.pi-charset.json` file is required in your repository.** `pi-charset-mcp` runs in zero-config adaptive mode out of the box (byte classification + 3-level sibling inference + `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` auto-inheritance + multi-CJK `grep`).

If you want to pin defaults for a strict GBK repo **without adding a `.pi-charset.json` file**, pass CLI flags (`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`) or `PI_CHARSET_*` environment variables directly to `pi-charset-mcp`.

Print ready-to-paste snippets or one-command installs:

```bash
npx pi-charset mcp-config --client codex
npx pi-charset mcp-config --client codex --encoding GBK --eol CRLF --prefer-legacy
npx pi-charset mcp-config --client antigravity
npx pi-charset mcp-config --client claude
```

### Codex (one-command CLI or `~/.codex/config.toml`)

```bash
# Zero-config (no .pi-charset.json needed)
codex mcp add pi-charset -- npx -y -p pi-charset pi-charset-mcp

# Or pin GBK + CRLF + short-header protection via CLI flags (still zero JSON files in repo)
codex mcp add pi-charset -- npx -y -p pi-charset pi-charset-mcp --encoding GBK --eol CRLF --prefer-legacy
```

### Antigravity / Cursor / Windsurf (`mcp_config.json`)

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

## 2. Exposed MCP Tools

All 7 tools share one in-memory session `ReadScope` (SHA-1 read baselines + bounded undo journal + nanosecond-stamped content cache):

| Tool | Purpose |
| --- | --- |
| `charset_read` | Encoding-safe read with `outline`, `ranges`, `offset`/`limit`, `hashlines`, and SHA-1 baseline recording |
| `charset_write` | Full-file write through Gate 1/2/3, atomic Windows retry replace, SHA-1 conflict check, and undo |
| `charset_edit` | Exact edit supporting `edits` (S/R), `hashlines`, `patch`, and `wholeFile` (returns updated Hashline anchors) |
| `charset_apply_patch` | Atomic pre-validated multi-file patch (`*** Begin Patch`, Aider S/R, or unified diff) with batch undo |
| `charset_grep` | Multi-encoding ripgrep (`UTF-8`, `GB18030`, `GBK`, `Big5`, `Shift_JIS`, `EUC-KR`, `EUC-JP`, `UTF-16`) |
| `charset_check` | Read-only file rule trace (`path` provided) or workspace health scan (`path` omitted) |
| `charset_fix` | Controlled `normalize_eol`, `auto_fix_eol`, `convert`, and `undo` without touching shell scripts |

---

## 3. Locking Down Short GBK Headers (`preferSourceOverUtf8`)

In rare cases, a very short BOM-less GBK file (for example a tiny `.h` header containing only a few Chinese characters whose bytes happen to satisfy 3-byte UTF-8 grammar) can pass strict `isUtf8` before GBK round-trip testing.

In strictly GBK-locked source trees, set `"preferSourceOverUtf8": true` on the root or per-directory override in `.pi-charset.json`:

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

Files carrying a UTF-8 BOM or non-GBK UTF-8 sequences continue to classify safely as UTF-8, while BOM-less files whose bytes are valid GBK stay locked as GBK.

---

## 4. Parallel Multi-Agent Workflow (`git worktree` + Pre-Commit Gate)

1. **Isolate concurrent agents with `git worktree`**: Give Pi, Codex, and Antigravity separate worktrees (for example main checkout for Keil + Pi, secondary worktree for Codex/Antigravity) so concurrent edits never collide on SHA-1 read baselines.
2. **Install the Git pre-commit hard gate once** (automatically shared across all worktrees via `git rev-parse --git-common-dir`):

```bash
npx pi-charset install-hook --strict-eol
```

3. **Declare agent rules in project `AGENTS.md` / `GEMINI.md`**: Instruct Codex and Antigravity to always use `pi-charset` MCP tools (`charset_read`, `charset_edit`, `charset_apply_patch`, `charset_write`, `charset_grep`, `charset_fix`) for source files and never use shell redirects, `Set-Content`, `iconv`, or `python -c` to rewrite source files.
