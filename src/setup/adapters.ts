// Host Adapter Registry for idempotent, non-destructive `pi-charset setup`, `uninstall`, `rollback`, and `doctor`.
// Uses permanent absolute Node + MCP entrypoints (no npx cache flakiness, no shell interpolation, no network on startup)
// and strictly distinguishes registered vs handshake_verified vs degraded states.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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

function buildMcpArgs(mcpEntryPath: string, client: HostClientId, opts: SetupOptions, prevArgs?: readonly string[]): string[] {
  const args = [mcpEntryPath, "--client", client];
  // When repairing/updating an existing registration without explicit caller flag overrides, preserve existing encoding/project flags.
  const preserved: string[] = [];
  if (Array.isArray(prevArgs) && prevArgs.length > 1) {
    const hasExplicit =
      opts.encoding !== undefined ||
      opts.eol !== undefined ||
      opts.preferLegacy !== undefined ||
      opts.hashlines !== undefined ||
      opts.autoCommit !== undefined;
    for (let i = 1; i < prevArgs.length; i++) {
      const tok = prevArgs[i];
      if (tok === "--client") { i++; continue; }
      if (tok === "--cwd" && i + 1 < prevArgs.length) {
        preserved.push(tok, prevArgs[++i]);
        continue;
      }
      if (!hasExplicit) {
        if ((tok === "--encoding" || tok === "--eol") && i + 1 < prevArgs.length) {
          preserved.push(tok, prevArgs[++i]);
        } else if (tok === "--prefer-legacy" || tok === "--hashlines" || tok === "--auto-commit") {
          preserved.push(tok);
        }
      }
    }
  }
  args.push(...preserved);
  if (opts.encoding) args.push("--encoding", opts.encoding);
  if (opts.eol) args.push("--eol", opts.eol);
  if (opts.preferLegacy) args.push("--prefer-legacy");
  if (opts.hashlines) args.push("--hashlines");
  if (opts.autoCommit) args.push("--auto-commit");
  return args;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function canonicalJsonHash(value: unknown): string {
  const sortObj = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortObj);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = sortObj((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return sha256Text(JSON.stringify(sortObj(value)));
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
  url?: string;
  serverUrl?: string;
  httpUrl?: string;
  transport?: string;
  defaultToolsApprovalMode?: string;
  [key: string]: unknown;
}

function isRemoteMcpObject(entry: Record<string, unknown>): boolean {
  if (typeof entry.url === "string" || typeof entry.serverUrl === "string" || typeof entry.httpUrl === "string") return true;
  if (typeof entry.transport === "string" && entry.transport.toLowerCase() !== "stdio") return true;
  return false;
}

function readJsonMcpEntry(configPath: string): {
  exists: boolean;
  parseError?: string;
  malformedEntryError?: string;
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
    const rawEntry = (servers as Record<string, unknown> | undefined)?.["pi-charset"];
    if (rawEntry !== undefined && (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry))) {
      return { exists: true, root, malformedEntryError: `Existing mcpServers["pi-charset"] is malformed (expected object)` };
    }
    const entry = rawEntry as JsonMcpRecord | undefined;
    if (entry && isRemoteMcpObject(entry)) {
      return { exists: true, root, entry, malformedEntryError: `Existing mcpServers["pi-charset"] uses a remote transport; refusing to overwrite with local stdio` };
    }
    return { exists: true, root, entry };
  } catch (e) {
    return { exists: true, parseError: (e as Error).message };
  }
}

interface SetupBackupRecord {
  readonly id: HostClientId;
  readonly kind: "json" | "toml";
  readonly savedAt: string;
  readonly previous?: unknown;
  readonly postEntryHash?: string | null;
  readonly existedBefore?: boolean;
  readonly rawBeforeBase64?: string;
  readonly postFileSha256?: string;
}

function saveBackupRecord(backupRoot: string, record: SetupBackupRecord): void {
  fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  const file = path.join(backupRoot, `${record.id}.json`);
  atomicWriteText(file, JSON.stringify(record, null, 2) + "\n");
}

function readBackupRecord(backupRoot: string, id: HostClientId): { found: boolean; record?: SetupBackupRecord } {
  const file = path.join(backupRoot, `${id}.json`);
  if (!fs.existsSync(file)) return { found: false };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as SetupBackupRecord;
    return { found: true, record: parsed };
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
  if (cur.malformedEntryError) {
    return { action: "failed", detail: `Refused to modify ${configPath}: ${cur.malformedEntryError}` };
  }
  const root: Record<string, unknown> = cur.root ? { ...cur.root } : {};
  const servers: Record<string, unknown> =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  const prev = cur.entry;

  if (desired === null) {
    if (!prev) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove pi-charset from ${configPath}` };
    delete servers["pi-charset"];
    root.mcpServers = servers;
    atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
    saveBackupRecord(backupRoot, {
      id,
      kind: "json",
      savedAt: new Date().toISOString(),
      previous: prev,
      postEntryHash: null,
    });
    return { action: "uninstalled", detail: `Removed pi-charset from ${configPath} (other MCP servers preserved)` };
  }

  if (prev && prev.command === desired.command && sameStringArray(prev.args, desired.args)) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = prev ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} pi-charset in ${configPath}` };
  }
  // Preserve ALL existing user settings on the pi-charset server entry (env, cwd, disabledTools, timeout, approval, unknown keys).
  const nextEntry: Record<string, unknown> = prev ? { ...prev, command: desired.command, args: desired.args } : { command: desired.command, args: desired.args };
  servers["pi-charset"] = nextEntry;
  root.mcpServers = servers;
  atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
  saveBackupRecord(backupRoot, {
    id,
    kind: "json",
    savedAt: new Date().toISOString(),
    previous: prev ?? null,
    postEntryHash: canonicalJsonHash(nextEntry),
  });
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} pi-charset in ${configPath} (existing options preserved)` };
}

function rollbackJsonMcpConfig(
  id: HostClientId,
  configPath: string,
  backupRoot: string,
  dryRun: boolean,
): { action: SetupActionResult["action"]; status: AdapterStatus; detail: string } {
  const bak = readBackupRecord(backupRoot, id);
  if (!bak.found || !bak.record) {
    return { action: "skipped", status: "unregistered", detail: `No setup backup found for ${id}` };
  }
  const cur = readJsonMcpEntry(configPath);
  if (cur.parseError) {
    return { action: "failed", status: "degraded", detail: `Refused rollback on invalid JSON at ${configPath}: ${cur.parseError}` };
  }
  const curHash = cur.entry !== undefined ? canonicalJsonHash(cur.entry) : null;
  if (bak.record.postEntryHash !== undefined && curHash !== bak.record.postEntryHash) {
    return {
      action: "failed",
      status: cur.entry ? "registered" : "unregistered",
      detail: `Refused rollback for ${configPath}: pi-charset entry changed after setup; inspect manually instead of overwriting edits.`,
    };
  }
  const prev = bak.record.previous as Record<string, unknown> | null;
  if (dryRun) {
    return {
      action: "rolled_back",
      status: prev ? "registered" : "unregistered",
      detail: `[dry-run] Would restore previous pi-charset entry in ${configPath}`,
    };
  }
  const root: Record<string, unknown> = cur.root ? { ...cur.root } : {};
  const servers: Record<string, unknown> =
    root.mcpServers && typeof root.mcpServers === "object" && !Array.isArray(root.mcpServers)
      ? { ...(root.mcpServers as Record<string, unknown>) }
      : {};
  if (prev === null) delete servers["pi-charset"];
  else servers["pi-charset"] = prev;
  root.mcpServers = servers;
  atomicWriteText(configPath, JSON.stringify(root, null, 2) + "\n");
  return {
    action: "rolled_back",
    status: prev ? "registered" : "unregistered",
    detail: `Rolled back pi-charset in ${configPath} (other servers preserved)`,
  };
}

// --- Codex TOML helpers (~/.codex/config.toml or $CODEX_HOME/config.toml) ---
// Multiline-string-aware surgical editor affecting ONLY `command` and `args` inside `[mcp_servers.pi-charset]`
// (supporting bare, single-quoted, and double-quoted table names and multiline `args = [...]`), preserving all
// comments, env/cwd/timeout/approval/unknown keys, and third-party sections verbatim; conservatively refuses
// ambiguous or unsupported TOML constructs rather than guessing.

const CODEX_MAIN_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"pi-charset"|'pi-charset'|pi-charset)\s*\]\s*(?:#.*)?$/;
const CODEX_SUBTABLE_HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:"pi-charset"|'pi-charset'|pi-charset)\s*\..*\]\s*(?:#.*)?$/;
const ANY_TOML_SECTION = /^\s*\[{1,2}[^\]]+\]{1,2}\s*(?:#.*)?$/;
const UNSUPPORTED_CODEX_INLINE_OR_DOTTED =
  /^\s*(?:mcp_servers\s*\.\s*(?:"pi-charset"|'pi-charset'|pi-charset)\s*(?:=|\.)|(?:"pi-charset"|'pi-charset'|pi-charset)\s*=)/;
const MCP_SERVERS_ROOT_HEADER = /^\s*\[\s*mcp_servers\s*\]\s*(?:#.*)?$/;

interface TomlSectionSpan {
  readonly start: number;
  readonly end: number;
  readonly isMain: boolean;
}

/** Walk lines tracking triple-quoted TOML multiline strings so fake `[table]` lines inside strings are ignored. */
function scanCodexToml(lines: readonly string[]): {
  mainSpans: TomlSectionSpan[];
  subSpans: TomlSectionSpan[];
  unsupportedError?: string;
} {
  const mainSpans: TomlSectionSpan[] = [];
  const subSpans: TomlSectionSpan[] = [];
  let multilineDelim: '"""' | "'''" | null = null;
  let inMcpServersRoot = false;
  let currentSpan: { start: number; isMain: boolean } | null = null;

  const closeCurrent = (endIdx: number) => {
    if (!currentSpan) return;
    const span: TomlSectionSpan = { start: currentSpan.start, end: endIdx, isMain: currentSpan.isMain };
    if (span.isMain) mainSpans.push(span);
    else subSpans.push(span);
    currentSpan = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (multilineDelim !== null) {
      let j = 0;
      while (j < line.length) {
        if (multilineDelim === '"""' && line[j] === "\\") { j += 2; continue; }
        if (line.startsWith(multilineDelim, j)) {
          multilineDelim = null;
          j += 3;
          break;
        }
        j++;
      }
      continue;
    }

    if (ANY_TOML_SECTION.test(line)) {
      closeCurrent(i);
      inMcpServersRoot = MCP_SERVERS_ROOT_HEADER.test(line);
      if (CODEX_MAIN_HEADER.test(line)) {
        currentSpan = { start: i, isMain: true };
      } else if (CODEX_SUBTABLE_HEADER.test(line)) {
        currentSpan = { start: i, isMain: false };
      }
      continue;
    }

    if (inMcpServersRoot && UNSUPPORTED_CODEX_INLINE_OR_DOTTED.test(line)) {
      return { mainSpans, subSpans, unsupportedError: `Unsupported inline/dotted pi-charset syntax at line ${i + 1}; edit ${"config.toml"} manually.` };
    }
    if (!currentSpan && /^\s*mcp_servers\s*\.\s*(?:"pi-charset"|'pi-charset'|pi-charset)\s*(?:=|\.)/.test(line)) {
      return { mainSpans, subSpans, unsupportedError: `Unsupported dotted-key mcp_servers.pi-charset syntax at line ${i + 1}; edit config.toml manually.` };
    }

    // Track triple-quoted multiline string openings on non-comment portions of this line.
    let inSingle = false;
    let inDouble = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      if (!inSingle && !inDouble && ch === "#") break;
      if (!inSingle && !inDouble && line.startsWith('"""', j)) {
        const closeAt = line.indexOf('"""', j + 3);
        if (closeAt === -1) { multilineDelim = '"""'; break; }
        j = closeAt + 2;
        continue;
      }
      if (!inSingle && !inDouble && line.startsWith("'''", j)) {
        const closeAt = line.indexOf("'''", j + 3);
        if (closeAt === -1) { multilineDelim = "'''"; break; }
        j = closeAt + 2;
        continue;
      }
      if (!inSingle && ch === '"') {
        if (inDouble && line[j - 1] === "\\") continue;
        inDouble = !inDouble;
      } else if (!inDouble && ch === "'") {
        inSingle = !inSingle;
      }
    }
  }
  closeCurrent(lines.length);
  if (mainSpans.length > 1) {
    return { mainSpans, subSpans, unsupportedError: "Duplicate [mcp_servers.pi-charset] tables found; refusing to modify ambiguous config." };
  }
  return { mainSpans, subSpans };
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
  const inner = s.slice(1, -1);
  const items: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[\s,]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    if (inner[i] === "#") {
      const nl = inner.indexOf("\n", i);
      if (nl === -1) break;
      i = nl + 1;
      continue;
    }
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

interface ParsedCodexSection {
  entry?: JsonMcpRecord;
  commandRange?: { start: number; end: number };
  argsRange?: { start: number; end: number };
  unsupportedError?: string;
}

function parseCodexSectionEntry(sectionLines: readonly string[]): ParsedCodexSection {
  let command: string | undefined;
  let args: string[] | undefined;
  let defaultToolsApprovalMode: string | undefined;
  let commandRange: { start: number; end: number } | undefined;
  let argsRange: { start: number; end: number } | undefined;

  for (let i = 1; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    if (/^\s*url\s*=/.test(line)) {
      return { unsupportedError: "Existing [mcp_servers.pi-charset] uses a remote url; refusing to overwrite with local stdio." };
    }
    const cm = /^\s*command\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (cm) {
      if (commandRange) return { unsupportedError: "Duplicate command key inside [mcp_servers.pi-charset]." };
      command = parseTomlStringToken(cm[1]);
      commandRange = { start: i, end: i + 1 };
      continue;
    }
    if (/^\s*command\s*=/.test(line)) {
      return { unsupportedError: "Unsupported command value syntax inside [mcp_servers.pi-charset]." };
    }
    const amStart = /^\s*args\s*=\s*(\[.*)$/.exec(line);
    if (amStart) {
      if (argsRange) return { unsupportedError: "Duplicate args key inside [mcp_servers.pi-charset]." };
      // Collect single-line or multi-line array until matching closing `]` outside strings/comments.
      let buf = amStart[1];
      let endIdx = i;
      const findClosingBracket = (text: string): number => {
        let inS = false;
        let inD = false;
        let depth = 0;
        for (let k = 0; k < text.length; k++) {
          const ch = text[k];
          if (!inS && !inD && ch === "#") {
            const nl = text.indexOf("\n", k);
            if (nl === -1) break;
            k = nl;
            continue;
          }
          if (!inS && inD && ch === "\\") {
            k++;
            continue;
          }
          if (!inS && ch === '"') {
            inD = !inD;
          } else if (!inD && ch === "'") {
            inS = !inS;
          } else if (!inS && !inD) {
            if (ch === "[") depth++;
            else if (ch === "]") {
              depth--;
              if (depth === 0) return k;
            }
          }
        }
        return -1;
      };
      let closePos = findClosingBracket(buf);
      while (closePos === -1 && endIdx + 1 < sectionLines.length) {
        endIdx++;
        buf += "\n" + sectionLines[endIdx];
        closePos = findClosingBracket(buf);
      }
      if (closePos === -1) {
        return { unsupportedError: "Unterminated args array inside [mcp_servers.pi-charset]." };
      }
      const trailing = buf.slice(closePos + 1).trim();
      if (trailing && !trailing.startsWith("#")) {
        return { unsupportedError: "Unsupported trailing tokens after args array inside [mcp_servers.pi-charset]." };
      }
      const parsedArgs = parseTomlStringArray(buf.slice(0, closePos + 1));
      if (!parsedArgs) {
        return { unsupportedError: "Unsupported args array elements inside [mcp_servers.pi-charset]." };
      }
      args = parsedArgs;
      argsRange = { start: i, end: endIdx + 1 };
      i = endIdx;
      continue;
    }
    const dm = /^\s*default_tools_approval_mode\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (dm) defaultToolsApprovalMode = parseTomlStringToken(dm[1]);
  }
  return {
    entry: command || args ? { command, args, ...(defaultToolsApprovalMode ? { defaultToolsApprovalMode } : {}) } : undefined,
    commandRange,
    argsRange,
  };
}

function readCodexTomlEntry(configPath: string): {
  exists: boolean;
  raw: string;
  entry?: JsonMcpRecord;
  mainSpan?: TomlSectionSpan;
  subSpans: TomlSectionSpan[];
  commandRange?: { start: number; end: number };
  argsRange?: { start: number; end: number };
  unsupportedError?: string;
} {
  if (!fs.existsSync(configPath)) return { exists: false, raw: "", subSpans: [] };
  const raw = fs.readFileSync(configPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const scanned = scanCodexToml(lines);
  if (scanned.unsupportedError) {
    return { exists: true, raw, subSpans: scanned.subSpans, unsupportedError: scanned.unsupportedError };
  }
  const mainSpan = scanned.mainSpans[0];
  if (!mainSpan) return { exists: true, raw, subSpans: scanned.subSpans };
  const sectionLines = lines.slice(mainSpan.start, mainSpan.end);
  const parsed = parseCodexSectionEntry(sectionLines);
  return {
    exists: true,
    raw,
    entry: parsed.entry,
    mainSpan,
    subSpans: scanned.subSpans,
    commandRange: parsed.commandRange,
    argsRange: parsed.argsRange,
    unsupportedError: parsed.unsupportedError,
  };
}

function formatNewCodexSection(desired: { command: string; args: string[] }): string[] {
  return [
    `[mcp_servers.pi-charset]`,
    `command = ${JSON.stringify(desired.command)}`,
    `args = ${JSON.stringify(desired.args)}`,
  ];
}

function updateCodexTomlConfig(
  configPath: string,
  backupRoot: string,
  desired: { command: string; args: string[] } | null,
  dryRun: boolean,
): { action: SetupActionResult["action"]; detail: string } {
  const cur = readCodexTomlEntry(configPath);
  if (cur.unsupportedError) {
    return { action: "failed", detail: `Refused to modify ${configPath}: ${cur.unsupportedError}` };
  }
  const eol = cur.raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = cur.raw ? cur.raw.split(/\r?\n/) : [];
  const rawBefore = cur.exists ? fs.readFileSync(configPath) : null;

  if (desired === null) {
    const ownedSpans = [...(cur.mainSpan ? [cur.mainSpan] : []), ...cur.subSpans].sort((a, b) => b.start - a.start);
    if (ownedSpans.length === 0) return { action: "unchanged", detail: `Not registered in ${configPath}` };
    if (dryRun) return { action: "uninstalled", detail: `[dry-run] Would remove [mcp_servers.pi-charset] from ${configPath}` };
    const nextLines = [...lines];
    for (const sp of ownedSpans) {
      let end = sp.end;
      while (end < nextLines.length && nextLines[end].trim() === "") end++;
      nextLines.splice(sp.start, end - sp.start);
    }
    const next = nextLines.join(eol).replace(/(\r?\n){3,}/g, `${eol}${eol}`);
    const finalText = next.endsWith(eol) || next === "" ? next : next + eol;
    atomicWriteText(configPath, finalText);
    saveBackupRecord(backupRoot, {
      id: "codex",
      kind: "toml",
      savedAt: new Date().toISOString(),
      existedBefore: cur.exists,
      ...(rawBefore ? { rawBeforeBase64: rawBefore.toString("base64") } : {}),
      postFileSha256: sha256Text(finalText),
    });
    return { action: "uninstalled", detail: `Removed [mcp_servers.pi-charset] from ${configPath}` };
  }

  if (cur.entry && cur.entry.command === desired.command && sameStringArray(cur.entry.args, desired.args)) {
    return { action: "unchanged", detail: `Already registered with current entrypoint in ${configPath}` };
  }
  const action = cur.mainSpan ? "updated" : "registered";
  if (dryRun) {
    return { action, detail: `[dry-run] Would ${action === "updated" ? "update" : "add"} [mcp_servers.pi-charset] in ${configPath}` };
  }

  let nextLines: string[];
  if (cur.mainSpan) {
    // Surgically update ONLY `command` and `args` inside the existing section, preserving env/cwd/timeout/approval/comments/unknown fields.
    const sec = lines.slice(cur.mainSpan.start, cur.mainSpan.end);
    const replacements: Array<{ start: number; end: number; line: string }> = [];
    if (cur.commandRange) replacements.push({ ...cur.commandRange, line: `command = ${JSON.stringify(desired.command)}` });
    if (cur.argsRange) replacements.push({ ...cur.argsRange, line: `args = ${JSON.stringify(desired.args)}` });
    replacements.sort((a, b) => b.start - a.start);
    for (const rep of replacements) {
      sec.splice(rep.start, rep.end - rep.start, rep.line);
    }
    if (!cur.commandRange) sec.splice(1, 0, `command = ${JSON.stringify(desired.command)}`);
    if (!cur.argsRange) sec.splice(Math.min(2, sec.length), 0, `args = ${JSON.stringify(desired.args)}`);
    nextLines = [...lines.slice(0, cur.mainSpan.start), ...sec, ...lines.slice(cur.mainSpan.end)];
  } else {
    const block = formatNewCodexSection(desired);
    const trimmed = [...lines];
    while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === "") trimmed.pop();
    nextLines = trimmed.length > 0 ? [...trimmed, "", ...block, ""] : [...block, ""];
  }
  const finalText = nextLines.join(eol);
  atomicWriteText(configPath, finalText);
  saveBackupRecord(backupRoot, {
    id: "codex",
    kind: "toml",
    savedAt: new Date().toISOString(),
    existedBefore: cur.exists,
    ...(rawBefore ? { rawBeforeBase64: rawBefore.toString("base64") } : {}),
    postFileSha256: sha256Text(finalText),
  });
  return { action, detail: `${action === "updated" ? "Updated" : "Registered"} [mcp_servers.pi-charset] in ${configPath} (existing options & approval policy preserved)` };
}

function rollbackCodexTomlConfig(
  configPath: string,
  backupRoot: string,
  dryRun: boolean,
): { action: SetupActionResult["action"]; status: AdapterStatus; detail: string } {
  const bak = readBackupRecord(backupRoot, "codex");
  if (!bak.found || !bak.record) {
    return { action: "skipped", status: "unregistered", detail: "No setup backup found for Codex CLI/IDE" };
  }
  const currentRaw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  if (bak.record.postFileSha256 && sha256Text(currentRaw) !== bak.record.postFileSha256) {
    return {
      action: "failed",
      status: "registered",
      detail: `Refused rollback for ${configPath}: file was modified after setup; inspect manually instead of overwriting edits.`,
    };
  }
  if (dryRun) {
    return {
      action: "rolled_back",
      status: bak.record.existedBefore ? "registered" : "unregistered",
      detail: `[dry-run] Would restore exact pre-setup bytes for ${configPath}`,
    };
  }
  if (!bak.record.existedBefore || !bak.record.rawBeforeBase64) {
    try { fs.unlinkSync(configPath); } catch { /* absent */ }
    return { action: "rolled_back", status: "unregistered", detail: `Removed ${configPath} (did not exist before setup)` };
  }
  const restored = Buffer.from(bak.record.rawBeforeBase64, "base64").toString("utf8");
  atomicWriteText(configPath, restored);
  const afterEntry = readCodexTomlEntry(configPath).entry;
  return {
    action: "rolled_back",
    status: afterEntry ? "registered" : "unregistered",
    detail: `Restored exact pre-setup bytes of ${configPath}`,
  };
}

function adapterPaths(home: string, explicitHome = false): Record<HostClientId, { label: string; configPath: string; dirHint: string; cliBin?: string }> {
  // Respect CODEX_HOME for real user environments; explicit isolated homeDir overrides take priority.
  const codexDir = !explicitHome && process.env.CODEX_HOME && process.env.CODEX_HOME.trim()
    ? path.resolve(process.env.CODEX_HOME.trim())
    : path.join(home, ".codex");
  return {
    pi: { label: "Pi", configPath: path.join(home, ".pi", "agent", "settings.json"), dirHint: path.join(home, ".pi"), cliBin: "pi" },
    codex: { label: "Codex CLI/IDE", configPath: path.join(codexDir, "config.toml"), dirHint: codexDir, cliBin: "codex" },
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
  const explicitHome = Boolean(opts.homeDir);
  const home = defaultHome(opts.homeDir);
  const paths = adapterPaths(home, explicitHome);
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
      if (cur.unsupportedError) {
        out.push({
          id,
          label: info.label,
          detected: true,
          cliPath,
          configPath: info.configPath,
          status: "degraded",
          detail: cur.unsupportedError,
        });
        continue;
      }
      if (!cur.entry) {
        out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "unregistered", detail: "Detected; pi-charset MCP not yet registered" });
        continue;
      }
      const runnable = isRunnableEntrypoint(cur.entry.command, cur.entry.args);
      const approvalTag = cur.entry.defaultToolsApprovalMode
        ? `approval=${cur.entry.defaultToolsApprovalMode}`
        : "inherits host approval policy";
      out.push({
        id,
        label: info.label,
        detected: true,
        cliPath,
        configPath: info.configPath,
        status: runnable ? "registered" : "degraded",
        detail: !runnable
          ? "Registered entrypoint is missing or stale; run `pi-charset doctor --fix`"
          : `Registered in ${info.configPath} (${approvalTag}; MCP guarded; native tools require rules/hooks)`,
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
    if (cur.malformedEntryError) {
      out.push({ id, label: info.label, detected: true, cliPath, configPath: info.configPath, status: "degraded", detail: cur.malformedEntryError });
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
  const explicitHome = Boolean(opts.homeDir);
  const home = defaultHome(opts.homeDir);
  const backupRoot = defaultBackupRoot(home, opts.stateDir);
  const nodePath = opts.nodePath || process.execPath;
  const mcpEntryPath = opts.mcpEntryPath || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "tools", "pi-charset-mcp.mjs");
  const dryRun = opts.dryRun === true;

  if (!node.ok && !opts.uninstall && !opts.rollback) {
    return {
      ok: false,
      node,
      results: [{ id: "codex", label: "Runtime", configPath: "", action: "failed", status: "degraded", detail: `Node ${node.current} does not meet ${node.required}. Upgrade Node.js and re-run.` }],
      smoke: null,
    };
  }

  const inspections = inspectClients({ homeDir: opts.homeDir, skipCliProbe: explicitHome });
  const targetIds: HostClientId[] = opts.clients?.length
    ? [...opts.clients]
    : inspections.filter((c) => c.detected && c.id !== "pi").map((c) => c.id);

  // If no clients were auto-detected and none explicitly specified, report cleanly without silently inventing configs.
  const results: SetupActionResult[] = [];
  const paths = adapterPaths(home, explicitHome);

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
      const rb =
        id === "codex"
          ? rollbackCodexTomlConfig(info.configPath, backupRoot, dryRun)
          : rollbackJsonMcpConfig(id, info.configPath, backupRoot, dryRun);
      results.push({
        id,
        label: info.label,
        configPath: info.configPath,
        action: rb.action,
        status: rb.status,
        detail: rb.detail,
      });
      continue;
    }

    const existingArgs = inspections.find((c) => c.id === id)?.entrypoint?.args;
    const desired = opts.uninstall ? null : { command: nodePath, args: buildMcpArgs(mcpEntryPath, id, opts, existingArgs) };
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
