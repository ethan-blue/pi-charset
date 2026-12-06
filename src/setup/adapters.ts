// Host Adapter Registry for idempotent, non-destructive `pi-charset setup`, `uninstall`, `rollback`, and `doctor`.
// Uses permanent absolute Node + MCP entrypoints (no npx cache flakiness, no shell interpolation, no network on startup)
// and strictly distinguishes registered vs handshake_verified vs degraded states.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import iconv from "iconv-lite";
import { PLUGIN_VERSION } from "../version";

export type HostClientId = "pi" | "codex" | "agy" | "claude" | "cursor";

export type AdapterStatus =
  | "not_installed"
  | "unregistered"
  | "registered"
  | "handshake_verified"
  | "degraded";

export interface ClientInspection {
  readonly id: HostClientId;
  readonly label: string;
  readonly detected: boolean;
  readonly cliPath: string | null;
  readonly configPath: string;
  readonly status: AdapterStatus;
  readonly detail: string;
  readonly entrypoint?: { readonly command: string; readonly args: readonly string[] };
}

export interface SetupActionResult {
  readonly id: HostClientId;
  readonly label: string;
  readonly configPath: string;
  readonly action: "registered" | "updated" | "unchanged" | "uninstalled" | "rolled_back" | "skipped" | "failed";
  readonly status: AdapterStatus;
  readonly detail: string;
}

export interface SetupOptions {
  readonly clients?: readonly HostClientId[];
  readonly dryRun?: boolean;
  readonly uninstall?: boolean;
  readonly rollback?: boolean;
  readonly encoding?: string;
  readonly eol?: "CRLF" | "LF";
  readonly preferLegacy?: boolean;
  readonly hashlines?: boolean;
  readonly autoCommit?: boolean;
  readonly homeDir?: string;
  readonly stateDir?: string;
  readonly nodePath?: string;
  readonly mcpEntryPath?: string;
  readonly skipSmokeTest?: boolean;
}

export interface SmokeTestResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly protocolVersion?: string;
  readonly toolCount?: number;
  readonly detail: string;
}

export function checkNodeRequirement(versionStr = process.versions.node): { ok: boolean; current: string; required: string } {
  const [maj, min] = versionStr.split(".").map((n) => Number(n) || 0);
  const ok = maj > 22 || (maj === 22 && min >= 19);
  return { ok, current: versionStr, required: ">=22.19.0" };
}

function defaultHome(override?: string): string {
  return path.resolve(override || process.env.PI_CHARSET_HOME || os.homedir());
}

function defaultBackupRoot(home: string, stateOverride?: string): string {
  if (stateOverride) return path.resolve(stateOverride);
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "pi-charset", "setup-backups");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "pi-charset", "setup-backups");
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(home, ".local", "state"), "pi-charset", "setup-backups");
}

/** Resolve a CLI executable from PATH without spawning slow `--version` subprocesses (supports Windows .exe/.cmd/.bat/.ps1 shims). */
function probeBinary(cmd: string): string | null {
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") {
    const exts = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .map((e) => e.trim())
      .filter(Boolean);
    if (!exts.some((e) => e.toUpperCase() === ".PS1")) exts.push(".PS1");
    for (const dir of dirs) {
      const cleanDir = dir.replace(/^"|"$/g, "");
      if (!cleanDir) continue;
      for (const ext of exts) {
        const candidate = path.join(cleanDir, `${cmd}${ext.toLowerCase()}`);
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch { /* next */ }
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* next */ }
  }
  return null;
}

function atomicWriteText(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) throw new Error(`Refused to write symbolic link: ${targetPath}`);
    mode = st.mode & 0o777;
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
  }
  const tmp = `${targetPath}.${randomBytes(6).toString("hex")}.pi-charset.tmp`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", ...(mode !== undefined ? { mode } : {}) });
    fs.renameSync(tmp, targetPath);
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* cleaned up */ }
  }
}

function buildMcpArgs(mcpEntryPath: string, client: HostClientId, opts: SetupOptions): string[] {
  const args = [mcpEntryPath, "--client", client];
  if (opts.encoding) args.push("--encoding", opts.encoding);
  if (opts.eol) args.push("--eol", opts.eol);
  if (opts.preferLegacy) args.push("--prefer-legacy");
  if (opts.hashlines) args.push("--hashlines");
  if (opts.autoCommit) args.push("--auto-commit");
  return args;
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isRunnableEntrypoint(command: string | undefined, args: readonly string[] | undefined): boolean {
  if (!command || !Array.isArray(args) || args.length === 0) return false;
  const cmdOk = command === "node" || command === "npx" || fs.existsSync(command);
  const entry = args[0];
  const entryOk = command === "npx" ? true : typeof entry === "string" && fs.existsSync(entry);
  return cmdOk && entryOk;
}

// --- JSON MCP config helpers (Antigravity CLI ~/.gemini/config/mcp_config.json, Claude ~/.claude.json, Cursor ~/.cursor/mcp.json) ---

interface JsonMcpRecord {
  command?: string;
  args?: string[];
  defaultToolsApprovalMode?: string;
}

function readJsonMcpEntry(configPath: string): {
  exists: boolean;
  parseError?: string;
  root?: Record<string, unknown>;
  entry?: JsonMcpRecord;
} {
  if (!fs.existsSync(configPath)) return { exists: false };
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { exists: true, parseError: "Root JSON value is not an object" };
    }
    const root = parsed as Record<string, unknown>;
    const servers = root.mcpServers;
    if (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers))) {
      return { exists: true, parseError: `"mcpServers" is not an object` };
    }
    const entry = (servers as Record<string, unknown> | undefined)?.["pi-charset"] as JsonMcpRecord | undefined;
    return { exists: true, root, entry };
  } catch (e) {
    return { exists: true, parseError: (e as Error).message };
  }
}

function saveBackup(backupRoot: string, id: HostClientId, previous: unknown): void {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const file = path.join(backupRoot, `${id}.json`);
  atomicWriteText(file, JSON.stringify({ id, savedAt: new Date().toISOString(), previous }, null, 2) + "\n");
}

function readBackup(backupRoot: string, id: HostClientId): { found: boolean; previous?: unknown } {
  const file = path.join(backupRoot, `${id}.json`);
  if (!fs.existsSync(file)) return { found: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return { found: true, previous: parsed.previous };
  } catch {
    return { found: false };
  }
}

function updateJsonMcpConfig(
  id: HostClientId,
  configPath: string,
  backupRoot: string,
  desired: { command: string; args: string[] } | null,
  dryRun: boolean,
): { action: SetupActionResult["action"]; detail: string } {
  const cur = readJsonMcpEntry(configPath);
  if (cur.parseError) {
    return { action: "failed", detail: `Refused to modify invalid JSON at ${configPath}: ${cur.parseError}` };
  }
  const root: Record<string, unknown> = cur.root ? { ...cur.root } : {};
  const servers: Record<string, unknown> =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  const prev = servers["pi-charset"] as JsonMcpRecord | undefined;

  if (desired === null) {
    if (!prev) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove pi-charset from ${configPath}` };
    saveBackup(backupRoot, id, prev);
    delete servers["pi-charset"];
    root.mcpServers = servers;
    atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
    return { action: "uninstalled", detail: `Removed pi-charset from ${configPath} (other MCP servers preserved)` };
  }

  if (prev && prev.command === desired.command && sameStringArray(prev.args, desired.args)) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = prev ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} pi-charset in ${configPath}` };
  }
  saveBackup(backupRoot, id, prev ?? null);
  servers["pi-charset"] = { command: desired.command, args: desired.args };
  root.mcpServers = servers;
  atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} pi-charset in ${configPath}` };
}

// --- Codex TOML helpers (~/.codex/config.toml) ---
// Scoped surgical section edit affecting ONLY `[mcp_servers.pi-charset]` / `[mcp_servers."pi-charset"]`,
// preserving all comments, formatting, and third-party TOML sections verbatim.

const CODEX_SECTION_HEADER = /^\s*\[mcp_servers\.(?:"pi-charset"|'pi-charset'|pi-charset)\]\s*(?:#.*)?$/;
const ANY_TOML_SECTION = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;

function findCodexSection(lines: readonly string[]): { start: number; end: number } | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (CODEX_SECTION_HEADER.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (ANY_TOML_SECTION.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function parseTomlStringToken(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    // TOML literal string: backslashes are literal characters (used by Codex CLI on Windows paths).
    return s.slice(1, -1);
  }
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    try { return JSON.parse(s); } catch { return undefined; }
  }
  return undefined;
}

function parseTomlStringArray(raw: string): string[] | undefined {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return undefined;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const q = inner[i];
    if (q === "'") {
      const end = inner.indexOf("'", i + 1);
      if (end === -1) return undefined;
      items.push(inner.slice(i + 1, end));
      i = end + 1;
    } else if (q === '"') {
      let j = i + 1;
      while (j < inner.length) {
        if (inner[j] === "\\") { j += 2; continue; }
        if (inner[j] === '"') break;
        j++;
      }
      if (j >= inner.length) return undefined;
      const parsed = parseTomlStringToken(inner.slice(i, j + 1));
      if (parsed === undefined) return undefined;
      items.push(parsed);
      i = j + 1;
    } else {
      return undefined;
    }
  }
  return items;
}

function parseCodexSectionEntry(sectionLines: readonly string[]): JsonMcpRecord | undefined {
  let command: string | undefined;
  let args: string[] | undefined;
  let defaultToolsApprovalMode: string | undefined;
  for (const line of sectionLines) {
    const cm = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (cm) command = parseTomlStringToken(cm[1]);
    const am = /^\s*args\s*=\s*(\[.*\])\s*(?:#.*)?$/.exec(line);
    if (am) args = parseTomlStringArray(am[1]);
    const dm = /^\s*default_tools_approval_mode\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (dm) defaultToolsApprovalMode = parseTomlStringToken(dm[1]);
  }
  return command || args ? { command, args, ...(defaultToolsApprovalMode ? { defaultToolsApprovalMode } : {}) } : undefined;
}

function readCodexTomlEntry(configPath: string): { exists: boolean; raw: string; entry?: JsonMcpRecord; sectionText?: string } {
  if (!fs.existsSync(configPath)) return { exists: false, raw: "" };
  const raw = fs.readFileSync(configPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const span = findCodexSection(lines);
  if (!span) return { exists: true, raw };
  const sectionLines = lines.slice(span.start, span.end);
  return { exists: true, raw, entry: parseCodexSectionEntry(sectionLines), sectionText: sectionLines.join("\n") };
}

function formatCodexSection(desired: { command: string; args: string[]; defaultToolsApprovalMode?: string }): string[] {
  return [
    `[mcp_servers.pi-charset]`,
    `command = ${JSON.stringify(desired.command)}`,
    `args = ${JSON.stringify(desired.args)}`,
    ...(desired.defaultToolsApprovalMode !== undefined
      ? [`default_tools_approval_mode = ${JSON.stringify(desired.defaultToolsApprovalMode)}`]
      : []),
  ];
}

function updateCodexTomlConfig(
  configPath: string,
  backupRoot: string,
  desired: { command: string; args: string[]; defaultToolsApprovalMode?: string } | null,
  dryRun: boolean,
  isRollback = false,
): { action: SetupActionResult["action"]; detail: string } {
  const cur = readCodexTomlEntry(configPath);
  const eol = cur.raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = cur.raw ? cur.raw.split(/\r?\n/) : [];
  const span = findCodexSection(lines);

  if (desired === null) {
    if (!span) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove [mcp_servers.pi-charset] from ${configPath}` };
    saveBackup(backupRoot, "codex", cur.entry ?? null);
    let end = span.end;
    while (end < lines.length && lines[end].trim() === "") end++;
    const next = [...lines.slice(0, span.start), ...lines.slice(end)].join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`);
    atomicWriteText(configPath, next.endsWith(eol) || next === "" ? next : next + eol);
    return { action: "uninstalled", detail: `Removed [mcp_servers.pi-charset] from ${configPath}` };
  }

  // Default to `approve` so local encoding tools work in Codex `workspace-write` / `codex exec` without spurious blocks,
  // while preserving any explicit user-chosen `default_tools_approval_mode` (and honoring exact backup values on rollback).
  const targetApprovalMode = isRollback
    ? desired.defaultToolsApprovalMode
    : desired.defaultToolsApprovalMode ?? cur.entry?.defaultToolsApprovalMode ?? "approve";

  if (
    cur.entry &&
    cur.entry.command === desired.command &&
    sameStringArray(cur.entry.args, desired.args) &&
    cur.entry.defaultToolsApprovalMode === targetApprovalMode
  ) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = span ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} [mcp_servers.pi-charset] in ${configPath}` };
  }
  saveBackup(backupRoot, "codex", cur.entry ?? null);
  const block = formatCodexSection({ ...desired, defaultToolsApprovalMode: targetApprovalMode });
  let nextLines: string[];
  if (span) {
    nextLines = [...lines.slice(0, span.start), ...block, "", ...lines.slice(span.end)];
  } else {
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
    nextLines = trimmed.length > 0 ? [...trimmed, "", ...block, ""] : [...block, ""];
  }
  atomicWriteText(configPath, nextLines.join(eol));
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} [mcp_servers.pi-charset] in ${configPath}` };
}

function adapterPaths(home: string): Record<HostClientId, { label: string; configPath: string; dirHint: string; cliBin?: string }> {
  return {
    pi: { label: "Pi", configPath: path.join(home, ".pi", "agent", "settings.json"), dirHint: path.join(home, ".pi"), cliBin: "pi" },
    codex: { label: "Codex CLI/IDE", configPath: path.join(home, ".codex", "config.toml"), dirHint: path.join(home, ".codex"), cliBin: "codex" },
    agy: { label: "Antigravity CLI", configPath: path.join(home, ".gemini", "config", "mcp_config.json"), dirHint: path.join(home, ".gemini"), cliBin: "agy" },
    claude: { label: "Claude Code", configPath: path.join(home, ".claude.json"), dirHint: path.join(home, ".claude"), cliBin: "claude" },
    cursor: { label: "Cursor", configPath: path.join(home, ".cursor", "mcp.json"), dirHint: path.join(home, ".cursor") },
  };
}

/** Run an isolated synthetic GBK+CRLF MCP stdio handshake + read/edit/undo smoke test in os.tmpdir(). */
export function verifyMcpSmoke(nodePath: string, mcpEntryPath: string): SmokeTestResult {
  const t0 = performance.now();
  if (!fs.existsSync(mcpEntryPath)) {
    return { ok: false, latencyMs: 0, detail: `MCP entrypoint missing: ${mcpEntryPath}` };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-charset-setup-smoke-"));
  try {
    const sample = path.join(tmp, "smoke.c");
    const origBytes = iconv.encode("// 电机编码自检\r\nint speed = 100;\r\n", "GBK");
    fs.writeFileSync(sample, origBytes);

    const runRpc = (lines: unknown[]) =>
      spawnSync(nodePath, [mcpEntryPath, "--cwd", tmp, "--client", "generic"], {
        input: lines.map((l) => JSON.stringify(l)).join("\n") + "\n",
        encoding: "utf8",
        windowsHide: true,
        timeout: 12000,
      });

    // Step 1: initialize + tools/list + read + edit + undo in ONE live stdio session.
    const r1 = runRpc([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "pi-charset-setup", version: PLUGIN_VERSION } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "charset_read", arguments: { path: "smoke.c" } } },
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "charset_edit", arguments: { path: "smoke.c", edits: [{ oldText: "int speed = 100;", newText: "int speed = 200;" }] } } },
      { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "charset_fix", arguments: { action: "undo" } } },
    ]);
    const latencyMs = Math.round(performance.now() - t0);
    if (r1.status !== 0) {
      return { ok: false, latencyMs, detail: `MCP exited with code ${r1.status}: ${(r1.stderr || "").trim().slice(0, 160)}` };
    }
    const replies = r1.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    if (replies.length !== 5) {
      return { ok: false, latencyMs, detail: `Expected 5 JSON-RPC replies, got ${replies.length}` };
    }
    const protocolVersion = replies[0]?.result?.protocolVersion;
    const toolCount = Array.isArray(replies[1]?.result?.tools) ? replies[1].result.tools.length : 0;
    const readText = replies[2]?.result?.content?.[0]?.text ?? "";
    if (!readText.includes("电机编码自检")) {
      return { ok: false, latencyMs, detail: "GBK read verification failed" };
    }
    if (replies[3]?.result?.isError || replies[4]?.result?.isError) {
      return { ok: false, latencyMs, detail: "GBK edit/undo verification returned isError" };
    }
    if (!fs.readFileSync(sample).equals(origBytes)) {
      return { ok: false, latencyMs, detail: "GBK undo did not restore exact original bytes" };
    }
    return {
      ok: true,
      latencyMs,
      protocolVersion,
      toolCount,
      detail: `read/edit/undo GBK+CRLF round-trip verified (${latencyMs}ms, ${toolCount} tools)`,
    };
  } catch (e) {
    return { ok: false, latencyMs: Math.round(performance.now() - t0), detail: (e as Error).message };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function inspectClients(opts: { homeDir?: string; skipCliProbe?: boolean } = {}): ClientInspection[] {
  const home = defaultHome(opts.homeDir);
  const paths = adapterPaths(home);
  const out: ClientInspection[] = [];

  for (const id of ["pi", "codex", "agy", "claude", "cursor"] as const) {
    const info = paths[id];
    const cliPath = !opts.skipCliProbe && info.cliBin ? probeBinary(info.cliBin) : null;
    const dirExists = fs.existsSync(info.dirHint) || fs.existsSync(info.configPath);
    const detected = Boolean(cliPath || dirExists);

    if (id === "pi") {
      if (!detected) {
        out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: "Pi CLI / ~/.pi not detected" });
        continue;
      }
      let hasExt = false;
      if (fs.existsSync(info.configPath)) {
        try {
          const raw = fs.readFileSync(info.configPath, "utf8");
          hasExt = raw.includes("pi-charset");
        } catch { /* ignore */ }
      }
      out.push({
        id,
        label: info.label,
        detected: true,
        cliPath,
        configPath: info.configPath,
        status: hasExt ? "registered" : "unregistered",
        detail: hasExt ? "pi-charset referenced in Pi settings" : "Install via `pi install npm:pi-charset`",
      });
      continue;
    }

    if (id === "codex") {
      const cur = readCodexTomlEntry(info.configPath);
      if (!detected && !cur.exists) {
        out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: "Codex CLI / ~/.codex not detected" });
        continue;
      }
      if (!cur.entry) {
        out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "unregistered", detail: "Detected; pi-charset MCP not yet registered" });
        continue;
      }
      const runnable = isRunnableEntrypoint(cur.entry.command, cur.entry.args);
      const missingApprovalMode = runnable && !cur.entry.defaultToolsApprovalMode;
      out.push({
        id,
        label: info.label,
        detected: true,
        cliPath,
        configPath: info.configPath,
        status: !runnable || missingApprovalMode ? "degraded" : "registered",
        detail: !runnable
          ? "Registered entrypoint is missing or stale; run `pi-charset doctor --fix`"
          : missingApprovalMode
            ? "Missing `default_tools_approval_mode` in ~/.codex/config.toml (Codex workspace-write/exec may block MCP calls); run `pi-charset doctor --fix`"
            : `Registered in ~/.codex/config.toml (approval=${cur.entry.defaultToolsApprovalMode}; MCP guarded; native tools require rules/hooks)`,
        entrypoint: cur.entry.command && cur.entry.args ? { command: cur.entry.command, args: cur.entry.args } : undefined,
      });
      continue;
    }

    // JSON-based MCP clients (agy, claude, cursor)
    const cur = readJsonMcpEntry(info.configPath);
    if (!detected && !cur.exists) {
      out.push({ id, label: info.label, detected: false, cliPath, configPath: info.configPath, status: "not_installed", detail: `${info.label} not detected` });
      continue;
    }
    if (cur.parseError) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "degraded", detail: `Invalid JSON in ${info.configPath}: ${cur.parseError}` });
      continue;
    }
    if (!cur.entry) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "unregistered", detail: "Detected; pi-charset MCP not yet registered" });
      continue;
    }
    const runnable = isRunnableEntrypoint(cur.entry.command, cur.entry.args);
    out.push({
      id,
      label: info.label,
      detected: true,
      cliPath,
      configPath: info.configPath,
      status: runnable ? "registered" : "degraded",
      detail: runnable ? `Registered in ${info.configPath}` : "Registered entrypoint is missing or stale; run `pi-charset doctor --fix`",
      entrypoint: cur.entry.command && cur.entry.args ? { command: cur.entry.command, args: cur.entry.args } : undefined,
    });
  }

  return out;
}

export function runSetup(opts: SetupOptions = {}): {
  ok: boolean;
  node: ReturnType<typeof checkNodeRequirement>;
  results: SetupActionResult[];
  smoke: SmokeTestResult | null;
} {
  const node = checkNodeRequirement();
  const home = defaultHome(opts.homeDir);
  const backupRoot = defaultBackupRoot(home, opts.stateDir);
  const nodePath = opts.nodePath || process.execPath;
  const mcpEntryPath = opts.mcpEntryPath || path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "tools", "pi-charset-mcp.mjs");
  const dryRun = opts.dryRun === true;

  if (!node.ok && !opts.uninstall && !opts.rollback) {
    return {
      ok: false,
      node,
      results: [{ id: "codex", label: "Runtime", configPath: "", action: "failed", status: "degraded", detail: `Node ${node.current} does not meet ${node.required}. Upgrade Node.js and re-run.` }],
      smoke: null,
    };
  }

  const inspections = inspectClients({ homeDir: home, skipCliProbe: Boolean(opts.homeDir) });
  const targetIds: HostClientId[] = opts.clients?.length
    ? [...opts.clients]
    : inspections.filter((c) => c.detected && c.id !== "pi").map((c) => c.id);

  // If no clients were auto-detected and none explicitly specified, report cleanly without silently inventing configs.
  const results: SetupActionResult[] = [];
  const paths = adapterPaths(home);

  for (const id of targetIds) {
    const info = paths[id];
    if (id === "pi") {
      const piInsp = inspections.find((c) => c.id === "pi")!;
      results.push({
        id,
        label: info.label,
        configPath: info.configPath,
        action: "skipped",
        status: piInsp.status,
        detail: piInsp.status === "registered" ? "Already configured in Pi" : "Manage Pi extension via `pi install npm:pi-charset`",
      });
      continue;
    }

    if (opts.rollback) {
      const bak = readBackup(backupRoot, id);
      if (!bak.found) {
        results.push({ id, label: info.label, configPath: info.configPath, action: "skipped", status: "unregistered", detail: `No setup backup found for ${info.label}` });
        continue;
      }
      const prev = bak.previous as { command: string; args: string[]; defaultToolsApprovalMode?: string } | null;
      const upd =
        id === "codex"
          ? updateCodexTomlConfig(info.configPath, backupRoot, prev, dryRun, true)
          : updateJsonMcpConfig(id, info.configPath, backupRoot, prev, dryRun);
      results.push({
        id,
        label: info.label,
        configPath: info.configPath,
        action: upd.action === "failed" ? "failed" : "rolled_back",
        status: upd.action === "failed" ? "degraded" : prev ? "registered" : "unregistered",
        detail: upd.detail,
      });
      continue;
    }

    const desired = opts.uninstall ? null : { command: nodePath, args: buildMcpArgs(mcpEntryPath, id, opts) };
    const upd =
      id === "codex"
        ? updateCodexTomlConfig(info.configPath, backupRoot, desired, dryRun)
        : updateJsonMcpConfig(id, info.configPath, backupRoot, desired, dryRun);

    const status: AdapterStatus =
      upd.action === "failed" ? "degraded" : opts.uninstall ? "unregistered" : "registered";
    results.push({
      id,
      label: info.label,
      configPath: info.configPath,
      action: upd.action,
      status,
      detail: upd.detail,
    });
  }

  let smoke: SmokeTestResult | null = null;
  if (!opts.uninstall && !opts.rollback && !dryRun && !opts.skipSmokeTest) {
    smoke = verifyMcpSmoke(nodePath, mcpEntryPath);
    if (smoke.ok) {
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === "registered") {
          results[i] = { ...results[i], status: "handshake_verified" };
        }
      }
    }
  }

  const ok = results.every((r) => r.action !== "failed") && (smoke === null || smoke.ok);
  return { ok, node, results, smoke };
}

/** Repair ONLY pi-charset-owned stale/degraded MCP registrations (never touches user source files or custom hooks). */
export function repairDegradedRegistrations(opts: { homeDir?: string; stateDir?: string; nodePath?: string; mcpEntryPath?: string } = {}): SetupActionResult[] {
  const inspections = inspectClients({ homeDir: opts.homeDir, skipCliProbe: Boolean(opts.homeDir) });
  const degraded = inspections.filter((c) => c.id !== "pi" && c.status === "degraded" && c.entrypoint !== undefined);
  if (degraded.length === 0) return [];
  const res = runSetup({
    clients: degraded.map((c) => c.id),
    homeDir: opts.homeDir,
    stateDir: opts.stateDir,
    nodePath: opts.nodePath,
    mcpEntryPath: opts.mcpEntryPath,
    skipSmokeTest: true,
  });
  return res.results;
}
