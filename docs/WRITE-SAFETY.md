# Write, Delete, Lock, and Rollback Safety Specification

This document defines the exact safety boundary and trust model for `pi-charset` file mutations (`write`, `edit`, `apply_patch`, `normalize_eol`, `auto_fix_eol`, `convert`, and `undo`).

## 1. Cross-Process Cooperative Locking (`src/file-lock.ts`)

All mutating entrypoints serialize per canonical target path through `withCooperativeFileLocks`:

- **Canonical key**: Resolves the deepest existing ancestor via `realpath`, joins remaining non-existent path segments, and normalizes Windows case/separators so aliases (`a/../b`, mixed case on Windows, directory symlinks) map to one lock key.
- **Per-user lock root with live validation**: Each key maps to `<lockRoot>/<sha256(key)>.lock`, where `<lockRoot>` defaults to a per-user directory under `os.tmpdir()` (overridable via `PI_CHARSET_LOCK_DIR`). Creation is cached per root, while the live root directory's type, ownership, and permissions are always re-validated before acquiring a claim.
- **Single-file `wx` claim interoperable with `v0.1.11`**: Acquires exclusively via `open(claimPath, "wx", 0o600)` at the exact same `<lockRoot>/<hash>.lock` path used by `v0.1.11` directory claims, so legacy `v0.1.11` processes and newer processes mutually exclude one another during upgrades. Writes owner JSON (`pid`, `token`, `createdAt`), records the claim file's exact 64-bit `BigInt` `(dev, ino)`, and **closes the file descriptor before invoking the callback** so multi-file batches hold zero open lock FDs.
- **No blind stale-lock theft**: Waiting callers retry with bounded backoff until timeout (default 10s, overridable via `PI_CHARSET_LOCK_TIMEOUT_MS`) and then fail cleanly with `LOCK_BUSY` (`outcome: "not_applied"`). Existing lock claims are never stolen solely by age.
- **Identity- and byte-verified release**: Release unlinks `claimPath` only when live `lstat(..., { bigint: true })` matches exact `(dev, ino)` AND full `ownerBytes` match bit-for-bit. Unexpected cleanup failures preserve the on-disk claim and surface `LOCK_INVARIANT_FAILED` (`outcome: "uncertain"`).
- **Deadlock-free ordering**: Multi-path operations (`apply_patch`, `undoBatch`) acquire locks in strict sorted canonical order. An `AsyncLocalStorage` lock stack rejects recursive re-entry or out-of-order nested locking with `LOCK_INVARIANT_FAILED`.

### Explicit Trust Boundary

Cross-process locking serializes **cooperative `pi-charset` processes running as the same OS user** sharing the same stable private lock root (Pi, Codex, Antigravity, Claude Code, Cursor, or CLI; compatible with official `v0.1.11` directory claims, excluding unlocked `v0.1.10`). It does **not** lock out non-cooperative external editors (`notepad`, `vim`, IDEs, `git checkout`), nor does it provide crash-atomic multi-file transactions or power-loss guarantees across directory rename. For non-cooperative writers:

- Pre-rename byte verification, synchronous session-epoch validation immediately before each `rename` submission (never misreporting an already-submitted `rename` as `not_applied`), and Gate 2 post-write verification detect concurrent interference.
- Validated no-op writes (`applied: false, changed: false, verified: true, committed: false`) preserve `mtime`/`ino` and skip undo journaling only after all version, Gate 1/3, permission, identity, cancellation, and session-epoch checks pass; no-op success is not a durability barrier for earlier external writes.
- Gate 2 mismatch always preserves on-disk state without rolling back over the external writer and throws `WRITE_VERIFY_FAILED` with `applied: true, verified: false, outcome: "uncertain"`.

## 2. Non-Regular File & Pre-Unlink Safety

- `writeEncodedLocked` and `atomicReplace` inspect `lstat` before reading or replacing and reject all non-regular targets (symlinks, directories, FIFOs, sockets, block/character devices) and multi-hardlink targets before touching disk or recording journal entries.
- Every unlink path (`apply_patch` Delete, `apply_patch` Move source removal, and `undo` of newly created files) runs `assertSafeRegularFileForDelete`, re-verifying:
  1. Regular file (`isFile() && !isSymbolicLink()`), single link (`nlink === 1`), writable mode (`(mode & 0o222) !== 0`) and `access(..., W_OK)`.
  2. Matching `(dev, ino)` file identity when recorded.
  3. Exact byte equality with the pre-validated snapshot.
- In `src/journal.ts`, each write records `afterIdentity` (`dev/ino`). When a chained undo replaces a file via temp-file rename, the immediately preceding matching journal entry refreshes its `afterIdentity` to the newly allocated inode, keeping chained session undos functional while still rejecting external unlink-and-recreate replacements even with identical bytes.

## 3. Partial-Batch Uncertainty Reporting

Multi-file operations (`apply_patch`, `auto_fix_eol`, `undoBatch`) cannot be made hardware-atomic across multiple paths on POSIX or NTFS. When a failure or cancellation happens **after one or more files have already mutated**:

- The operation fails with a structured `CharsetFault` / `UndoResult.fault` carrying `applied: true`, `verified: false`, `committed: false`, `outcome: "uncertain"`, `completedCount`, and `batchId` (when applicable).
- Remaining journal entries stay intact so the user or agent can inspect disk state and selectively undo or retry.

## 4. MCP Protocol & Installer Safety

- **MCP protocol & multi-caller concurrency**:
  - **Cancellation**: `startMcpStdioServer` registers each request's `AbortController` at queue entry (never cancelling `initialize`), propagates `signal` into write/edit/patch/maintenance/undo paths, rejects duplicate active IDs (`-32600`) without breaking original cancellation ownership, and bounds admission by batch member count (`<= 64`) and raw bytes (`<= 32 MiB`) with zero responses for overloaded notifications.
  - **Per-caller read receipts & multi-file `expectedVersions`**: `charset_read` emits a structured `readReceipt` (`{ path, version, callerId? }`) and isolates baselines per `callerId` on `ReadScope.callerBaselines` so another logical agent's write on a shared MCP dispatcher never refreshes this caller's baseline. `charset_apply_patch` accepts per-target `expectedVersions` (SHA-1 or `"absent"`) and `callerId` and validates all targets in preflight before touching disk.
  - **Three-state route evaluation (`src/routing.ts`)**: `evaluateEncodingRoute` classifies full file bytes plus project policy into `native_safe`, `protected_required`, or `insufficient_evidence` (never prefix-only sniffing), keeping 4 KiB/64 KiB ASCII-prefix + GBK-tail files, dual-valid `0xC2 0xA9` bytes under legacy rules, and ASCII/empty/new files in GBK/CRLF repos on the protected path.
  - **Fail-closed CLI check & honest doctor layers**: `pi-charset check` reports unreadable or missing paths as `READ_FAILED` (`unchecked: true`) with non-zero exit code; `pi-charset doctor` detects AGY project-level `.agents` MCP config shadowing and separates `protectionLayers` (`mcpRegistered`, `mcpHandshakeVerified`, `gitPreCommitEnforced`, `nativeToolGuard: "not_enforced_by_mcp"`).
  - **Tool annotations**: Mutating MCP tools (`charset_write`, `charset_edit`, `charset_apply_patch`, `charset_fix`) declare `destructiveHint: true`; read-only tools declare `readOnlyHint: true, destructiveHint: false`.
- **Host setup adapters (`src/setup/adapters.ts`)**:
  - JSON merge updates only `command` and `args`, preserving unknown fields (`env`, `cwd`, `timeout`, permissions, extra flags) and refusing malformed or remote-URL entries.
  - Codex TOML updates surgically edit only `command` and `args`, inherit the host's approval policy by default (never injecting blanket `default_tools_approval_mode = "approve"`), respect multiline strings and `CODEX_HOME`, and refuse duplicate/inline/dotted/remote forms.
  - **Managed host routing rules (`src/setup/adapters.ts`)**: `pi-charset setup` installs an idempotent marker-fenced routing block (`<!-- pi-charset:rules:start/end -->`) into detected host instruction files (`~/.codex*/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.gemini/GEMINI.md`; opt-out via `--no-rules`), preserving existing user rules, original CRLF/LF line endings, and symlink aliases across `.codex_*` profiles. Refuses malformed partial markers, removes only the managed block on `--uninstall`, and verifies post-setup SHA-256 on `--rollback`. `pi-charset doctor` reports `hostRules` and `protectionLayers.hostRulesInstalled` / `hostRulesMissingClients`.
  - Rollback verifies exact post-setup fingerprints (JSON entry SHA-256 / Codex file SHA-256 / rule file SHA-256) and refuses to overwrite files modified after setup.
