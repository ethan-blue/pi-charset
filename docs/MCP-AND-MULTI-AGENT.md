# Multi-Agent Collaboration & Same-Core MCP (`pi-charset-mcp`)

English | [简体中文](./zh-CN/MCP-AND-MULTI-AGENT.md)

When a team maintains a permanent legacy-encoded codebase (such as GBK embedded C/H firmware or legacy Java) across **Pi**, **Codex**, **Antigravity**, and **Claude Code**, mixing different third-party encoding tools causes subtle rule drift and silent corruption.

`pi-charset` solves this with **one shared core, two runtime form factors, and one Git commit gate** reading the same repository `.pi-charset.json`:

1. **Native Pi Extension (`src/index.ts`)**: Preserves Pi’s built-in tool names and `shellGuard` interception. Uses the Rust bridge for eligible searches and read views when the binary is available, with the TypeScript backend covering regular reads and mutations.
2. **Same-Core Stdio MCP Server (`pi-charset-mcp`)**: Ships compiled standard ESM in `dist/` (runs cleanly when installed inside `node_modules/pi-charset/` with **no external MCP SDK dependencies** and **optional Pi peer dependencies** so standalone installs do not pull in Pi). Exposes the exact same deterministic byte classifier, Gate 1/2/3 write protection, SHA-1 baselines & request-level `expectedVersion` concurrency, Windows atomic retry replacement, 4 edit modes, multi-file `apply_patch`, multi-encoding `grep`, bounded views, controlled EOL/encoding repair, and zero-side-effect dry-run undo to **Codex**, **Antigravity**, **Claude Code**, **Cursor**, and **Windsurf**.
3. **Git Pre-Commit Encoding Gate (`pi-charset install-hook`)**: Runs on the exact same compiled core (`dist/`), inspects actual Git index stage-0 blobs (`--staged`, handling Chinese/special paths via `-z` and honoring `.gitattributes` + `core.hooksPath`), and blocks damaged bytes, mixed CRLF/LF, or encoding drift before they enter Git history.

---

## 1. Quick MCP Setup (Zero `.pi-charset.json` Required)

**No `.pi-charset.json` file is required in your repository.** `pi-charset-mcp` runs in zero-config adaptive mode out of the box (byte classification + 3-level sibling inference + `.editorconfig`/`.gitattributes`/`pom.xml`/`CMakeLists.txt` auto-inheritance + multi-CJK `grep`).

If you want to pin defaults for a strict GBK repo **without adding a `.pi-charset.json` file**, pass CLI flags (`--encoding GBK --eol CRLF --prefer-legacy --hashlines --auto-commit`) or `PI_CHARSET_*` environment variables directly to `pi-charset-mcp`.

Print ready-to-paste snippets or run one-command idempotent setup (registers permanent absolute `node` + `pi-charset-mcp.mjs` paths without touching third-party MCP servers, and verifies GBK/CRLF round-trip in an isolated temp dir):

```bash
# Automatic detection & registration for Codex / Antigravity / Claude / Cursor
npx pi-charset setup --dry-run
npx pi-charset setup
npx pi-charset setup --uninstall
npx pi-charset setup --rollback

# Diagnostics, health JSON, and safe repair of stale pi-charset entries
npx pi-charset doctor --json
npx pi-charset doctor --fix

# Local-only sanitized incident feedback (never uploads or opens browsers; set PI_CHARSET_DIAGNOSTICS=0 to disable)
npx pi-charset feedback list
npx pi-charset feedback preview <fingerprint>
npx pi-charset feedback issue-url <fingerprint>

# Or print config snippets manually
npx pi-charset mcp-config --client codex
npx pi-charset mcp-config --client cursor --local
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
| `charset_read` | Encoding-safe read with `outline`, `ranges`, `offset`/`limit`, `hashlines`, strict byte budgets (including single giant lines), and SHA-1 `version` in `structuredContent` |
| `charset_write` | Full-file write through Gate 1/2/3 (pre-write NUL guard, Gate 2 before `autoCommit`), optional `expectedVersion`, atomic Windows retry, undo, and structured status (`applied`/`verified`/`committed`/`undoId`/`version`/`encoding`/`eol`/`bytesOnDisk`) |
| `charset_edit` | Exact edit supporting `edits` (S/R), `hashlines`, `patch`, and `wholeFile` with optional `expectedVersion`, updated anchors, and structured status |
| `charset_apply_patch` | Pre-validated multi-file patch (`*** Begin Patch`, Aider S/R, unified diff) with deadlock-free path locks, move source re-verification before unlink, and batch undo |
| `charset_grep` | Multi-encoding ripgrep (`UTF-8`, `GB18030`, `GBK`, `Big5`, `Shift_JIS`, `EUC-KR`, `EUC-JP`, `UTF-16`) with explicit failure propagation (`isError: true` on invalid regex) |
| `charset_check` | Read-only file rule trace (`path` provided) or workspace health scan (`path` omitted) |
| `charset_fix` | Controlled `normalize_eol`, `auto_fix_eol`, `convert`, and `undo` (with zero-side-effect `dryRun: true` preview) without touching shell scripts |

`charset_read` and `charset_grep` include the displayed text in `structuredContent.text` as well as in the standard MCP text block. Clients that prefer structured output can still see source text and matching lines. A file edit should use the `version` returned by the read as `expectedVersion`.

For a union of exact strings, pass `patterns` with up to 16 literals in place of `pattern`. Each matching line is returned once. For pagination, start with `page: {}` and a `limit` of up to 100. Continue with `page` set to the returned `nextCursor` and keep the same query, scope, and options. Pages use relative path and line order, require `context: 0`, and return matching lines. A cursor resumes a live query, so changes to the project can affect later pages.

Multi-file patches preflight their inputs and atomically replace individual files. A failure after one replacement can leave already applied operations on disk. Inspect the per-operation results and use the batch undo entry when supplied.

---

## 3. Understanding Encoding Policies & `--prefer-legacy` (`preferSourceOverUtf8`)

Keep three distinct policy concepts clear when configuring a repository:

- **Preserve**: Existing files keep their detected encoding, BOM, and line endings by default (`protectUtf8: true` preserves UTF-8 files).
- **Default**: `--encoding` / `sourceEncoding` and `--eol` / `newFileLineEnding` choose the encoding/EOL for new files, pure-ASCII files, or tie-breaking when no stronger byte evidence exists.
- **Force**: Per-pattern `"force": true` in `.pi-charset.json` explicitly mandates an encoding (required for single-byte codepages like `windows-1252`).

> **Scope `--prefer-legacy` / `preferSourceOverUtf8` carefully on mixed repos**: Whenever BOM-less UTF-8 bytes also decode losslessly as GBK (for example `# 你好` in UTF-8 is also valid GBK bytes `# 浣犲ソ`), `preferSourceOverUtf8: true` resolves the overlap in favor of GBK. For mixed repos containing both legacy C/H files and UTF-8 Markdown/JSON docs, scope `"preferSourceOverUtf8": true` to legacy source overrides (e.g. `src/**/*.c`, `include/**/*.h`) and keep `docs/**` / `*.md` / `*.json` on UTF-8, rather than passing `--prefer-legacy` globally.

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

## 4. Parallel Multi-Agent Workflow (`expectedVersion`, `git worktree` & Pre-Commit Gate)

Know what each safety layer guarantees:

- **Request-level `expectedVersion`**: Pass the SHA-1 `version` returned by `charset_read` (or `"absent"` for new files) to `charset_write` / `charset_edit`. Even when two logical agents share one MCP process, a stale writer is rejected with `[STALE_VERSION; not_applied]` instead of overwriting the other agent's edit.
- **Atomic temp-file rename + in-process path locks**: Prevents torn reads and serializes concurrent calls within one process; it is not a cross-process OS mutex against arbitrary external editors.
- **Isolate concurrent agents with `git worktree`**: Give Pi, Codex, and Antigravity separate worktrees (e.g. main checkout for Keil + Pi, secondary worktree for Codex/Antigravity) so parallel writers never collide.
- **Install the Git pre-commit hard gate once** (honors `core.hooksPath` and automatically shares across linked worktrees via `git rev-parse --git-common-dir`):

```bash
npx pi-charset install-hook --strict-eol
```

- **Declare agent rules in project `AGENTS.md` / `GEMINI.md`**: MCP `instructions` guide tool choice but cannot disable host-native tools on their own; instruct Codex and Antigravity explicitly to use `pi-charset` MCP tools for source files and keep the Git `pre-commit` hook active as the final gate.
