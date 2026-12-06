// Same-core stdio MCP server (`pi-charset-mcp`) for Codex, Antigravity, Claude Code, Cursor, and other MCP clients.
// Runs directly on pi-charset's Pi-independent core (deterministic classifier, Gate 1/2/3, SHA-1 baselines, request-level
// expectedVersion concurrency, atomic Windows retries, 4 edit modes, multi-file apply_patch, multi-encoding grep,
// bounded outline/ranges/window views, controlled repair, and zero-side-effect dry-run undo).
import { once } from "node:events";
import * as path from "node:path";
import { findNearestConfig, getRuntimeDefaults } from "../config";
import { getIncidentRecorder, type IncidentRecorder } from "../diagnostics/incidents";
import { containsNul } from "../encoding/classify";
import { detectSupportedImageMimeType } from "../encoding/mime";
import { compactRangeDiff, executeApplyPatch } from "../edit/apply-patch-core";
import { EditError } from "../edit/diagnostics";
import { CharsetFault, isCharsetFault, REPORTABLE_FAULT_CODES, toMcpErrorEnvelope, type FaultMetadata } from "../faults";
import { formatUpdatedHashlines, planHashlineEdits, type HashlineOp } from "../edit/hashline";
import { planPatchEdits } from "../edit/patch";
import { resolveEditPath, resolveReadPathCompat } from "../edit/paths";
import { planEdits, planWholeFile, type EditReplacement, type PlannedText } from "../edit/plan";
import { searchFiles } from "../grep-core";
import { undoWrite } from "../journal";
import {
  autoFixMixedLineEndings,
  convertFileEncoding,
  explainFileEncoding,
  normalizeFileLineEndings,
  runQuickCharsetCheck,
} from "../maintenance";
import { drainEncodingNotes, notesToSuffix } from "../notify";
import {
  commitPlanLocked,
  createReadScope,
  makeReadOperations,
  prepareEditWithPlan,
  withPathLock,
  writeFileDetailed,
  type ReadFileMeta,
  type ReadScope,
} from "../operations";
import { buildFileOutline, formatLineRanges, sliceLinesBounded, type LineRange } from "../read-view";
import { PLUGIN_VERSION } from "../version";

const SUPPORTED_PROTOCOLS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_PENDING_REQUESTS = 64;
const MAX_CONCURRENT_READS = 8;
const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const READ_ONLY_TOOLS = new Set(["charset_read", "charset_grep", "charset_check"]);
const MCP_INSTRUCTIONS =
  "pi-charset-mcp works out-of-the-box with zero configuration (no .pi-charset.json needed). " +
  "Use charset_read, charset_edit, charset_apply_patch, charset_write, charset_grep, charset_check, and charset_fix " +
  "for all text file operations to preserve exact encodings (GBK/GB18030/Big5/Shift_JIS/EUC-KR/UTF-16/UTF-8), BOM, and CRLF/LF line endings. " +
  "When multiple agents share a workspace, pass the `version` returned by charset_read as `expectedVersion` to charset_write/charset_edit.";

class InputValidationError extends CharsetFault {
  constructor(message: string) {
    super(`[INVALID_INPUT; not_applied] ${message}`, {
      code: "INVALID_INPUT",
      category: "input",
      phase: "validate",
      outcome: "not_applied",
      retryable: false,
      actionHint: "Fix the tool input parameters and retry.",
    });
    this.name = "InputValidationError";
  }
}

function mapClientName(raw: unknown): string {
  if (typeof raw !== "string") return "generic";
  const s = raw.trim().toLowerCase();
  if (s.includes("codex")) return "codex";
  if (s.includes("antigravity-ide")) return "antigravity-ide";
  if (s.includes("antigravity-app")) return "antigravity-app";
  if (s.includes("antigravity") || s === "agy") return "agy";
  if (s.includes("claude")) return "claude";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("windsurf")) return "windsurf";
  if (s === "pi") return "pi";
  return "generic";
}

function toolToOperation(toolName: string): string {
  switch (toolName) {
    case "charset_read": return "read";
    case "charset_write": return "write";
    case "charset_edit": return "edit";
    case "charset_apply_patch": return "apply_patch";
    case "charset_grep": return "grep";
    case "charset_check": return "check";
    case "charset_fix": return "fix";
    default: return "unknown";
  }
}

function faultFromCaught(err: unknown): FaultMetadata {
  if (isCharsetFault(err)) return err.fault;
  if (err instanceof EditError) return err.toFaultMetadata();
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return { code: "NOT_FOUND", category: "io", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Check the file path and retry." };
  }
  if (code === "EACCES" || code === "EPERM") {
    return { code: "PERMISSION_DENIED", category: "io", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Check file permissions and retry." };
  }
  if (code === "EBUSY") {
    return { code: "LOCK_BUSY", category: "io", phase: "commit", retryable: true, outcome: "not_applied", actionHint: "Close external editors locking the file and retry." };
  }
  return {
    code: "INTERNAL",
    category: "engine",
    phase: "unknown",
    outcome: "unknown",
    retryable: false,
    actionHint: "Re-read the target file to verify on-disk state; run `pi-charset feedback list` to inspect sanitized local diagnostics.",
  };
}

function coercePathArg(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  return raw && raw.trim() ? raw : undefined;
}

function coerceOptionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "boolean") return val;
  throw new InputValidationError(`"${key}" must be a boolean (received ${JSON.stringify(val)}).`);
}

function coerceOptionalString(args: Record<string, unknown>, key: string): string | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "string") return val;
  throw new InputValidationError(`"${key}" must be a string (received ${typeof val}).`);
}

function coerceNumberArg(args: Record<string, unknown>, key: string): number | undefined {
  const val = args[key];
  if (val === undefined) return undefined;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  throw new InputValidationError(`"${key}" must be a finite number (received ${JSON.stringify(val)}).`);
}

function coerceArrayArg<T>(val: unknown, key: string, wrapSingleObject = false): T[] | undefined {
  if (val === undefined) return undefined;
  if (Array.isArray(val)) return val as T[];
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed as T[];
      if (wrapSingleObject && parsed && typeof parsed === "object") return [parsed as T];
    } catch { /* fall through */ }
  }
  if (wrapSingleObject && val && typeof val === "object") return [val as T];
  throw new InputValidationError(`"${key}" must be an array.`);
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ToolCallOutcome {
  text: string;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

const HASHLINE_ITEM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["op"],
  properties: {
    op: { type: "string", enum: ["replace", "delete", "insert_after", "insert_before"] },
    start: { type: "string", description: "Start anchor (<line>:<2-hex>) for replace/delete." },
    end: { type: "string", description: "Optional inclusive end anchor (<line>:<2-hex>) for multi-line replace/delete." },
    anchor: { type: "string", description: "Anchor (<line>:<2-hex>) for insert_after/insert_before." },
    content: { type: "string", description: "Replacement or inserted text." },
  },
} as const;

export const MCP_TOOLS = [
  {
    name: "charset_read",
    description:
      "Read a text file preserving exact encoding/BOM/EOL (GBK, GB18030, Big5, Shift_JIS, EUC-KR, UTF-16, UTF-8) and return its SHA-1 version for safe edits. Supports outline=true, ranges=[[start,end],...], offset/limit, and hashlines=true. Output is strictly bounded.",
    annotations: {
      title: "Read File (Encoding-Safe)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Target file path (required unless file_path is given)." },
        file_path: { type: "string", description: "Alias for path." },
        offset: { type: "number", description: "1-based start line." },
        limit: { type: "number", description: "Maximum lines to read." },
        ranges: {
          type: "array",
          items: { type: "array", items: { type: "number" }, minItems: 2, maxItems: 2 },
          description: "Disjoint 1-based inclusive [[start, end], ...] line slices.",
        },
        outline: { type: "boolean", description: "Return symbol outline with <line>:<2-hex>| anchors and [..endLine] ranges." },
        hashlines: { type: "boolean", description: "Prefix lines with <line>:<2-hex>| Hashline anchors." },
        cwd: { type: "string", description: "Optional workspace root override for relative paths." },
      },
    },
  },
  {
    name: "charset_write",
    description:
      "Write a file through pi-charset's Gate 1/2/3 safety pipeline (preserves existing encoding/BOM/EOL or inherits sibling/config encoding, atomic temp-file replace with Windows lock retries, SHA-1 baseline & optional expectedVersion check, and session undo).",
    annotations: {
      title: "Write File (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        path: { type: "string", description: "Target file path (required unless file_path is given)." },
        file_path: { type: "string", description: "Alias for path." },
        content: { type: "string", description: "Full UTF-8 text content to encode and write safely." },
        expectedVersion: {
          type: "string",
          description: "Optional SHA-1 version from a prior read/write/edit (or 'absent' to assert new file) for multi-agent concurrency.",
        },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_edit",
    description:
      "Edit a file atomically while preserving its exact encoding, BOM, line endings, and untouched bytes. Supply exactly one of: edits ([{oldText, newText}]), hashlines (anchored replace/delete/insert_after/insert_before), patch (unified/Codex/Aider diff), or wholeFile.",
    annotations: {
      title: "Edit File (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Target file path (required unless file_path is given)." },
        file_path: { type: "string", description: "Alias for path." },
        edits: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["oldText", "newText"],
            properties: { oldText: { type: "string" }, newText: { type: "string" } },
          },
          description: "Exact non-overlapping Search/Replace pairs.",
        },
        hashlines: {
          type: "array",
          items: HASHLINE_ITEM_SCHEMA,
          description: "Content-addressed Hashline ops ({op:'replace'|'delete'|'insert_after'|'insert_before', ...}).",
        },
        patch: { type: "string", description: "Single-file unified diff, Codex patch, or Aider SEARCH/REPLACE block." },
        wholeFile: { type: "string", description: "Complete replacement text for the file." },
        expectedVersion: {
          type: "string",
          description: "Optional SHA-1 version from a prior read/write/edit for multi-agent optimistic concurrency.",
        },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_apply_patch",
    description:
      "Pre-validate and apply a multi-file patch (Codex `*** Begin Patch` with Update/Hashline/Add/Delete/Move, Aider multi-file SEARCH/REPLACE, or unified `diff --git`) across mixed GBK/UTF-8 files with deadlock-free path locking and batch undo.",
    annotations: {
      title: "Apply Multi-File Patch (Encoding-Safe)",
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["patch"],
      properties: {
        patch: { type: "string", description: "Multi-file patch text." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_grep",
    description:
      "Search files across UTF-8, GBK, GB18030, Big5, Shift_JIS, EUC-KR, EUC-JP, and UTF-16 using encoding-verified multi-pass ripgrep. Supports filesOnly=true and hashlines=true. Propagates ripgrep errors explicitly.",
    annotations: {
      title: "Search Files (Multi-Encoding)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: { "antigravity/alwaysLoad": true },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Search pattern (regex by default, or literal when literal=true)." },
        path: { type: "string", description: "Directory or file to search (default: workspace root)." },
        file_path: { type: "string", description: "Alias for path." },
        glob: { type: "string", description: "Optional ripgrep file glob filter (e.g. '*.c')." },
        ignoreCase: { type: "boolean" },
        literal: { type: "boolean" },
        context: { type: "number" },
        limit: { type: "number" },
        hashlines: { type: "boolean", description: "Add <line>:<2-hex>| anchors to matching lines." },
        filesOnly: { type: "boolean", description: "Return matching file paths and hit counts only." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_check",
    description:
      "Read-only encoding diagnostics: pass `path` to explain a single file's byte verdict, matched rule, BOM/EOL, and write status; omit `path` to run a workspace health scan for mixed line endings and damaged/unknown files.",
    annotations: {
      title: "Check Encoding & Health",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Optional file path for detailed encoding rule explanation." },
        file_path: { type: "string", description: "Alias for path." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_fix",
    description:
      "Controlled, Gate-1/2-verified encoding maintenance & undo: normalize_eol (single file CRLF/LF), auto_fix_eol (batch mixed-EOL repair to majority style), convert (verified transcoding with BOM control), or undo (revert latest session write/batch; supports zero-side-effect dryRun=true preview).",
    annotations: {
      title: "Fix Encoding / EOL / Undo",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["normalize_eol", "convert", "auto_fix_eol", "undo"] },
        path: { type: "string", description: "Target file path (required for normalize_eol and convert; optional for auto_fix_eol)." },
        file_path: { type: "string", description: "Alias for path." },
        to: { type: "string", description: "Target EOL ('CRLF'|'LF') for normalize_eol, or target encoding ('UTF-8'|'GBK'|'GB18030'|...) for convert." },
        bom: { type: "boolean", description: "Optional BOM override for convert." },
        dryRun: { type: "boolean", description: "Preview change without modifying disk or consuming journal entries." },
        target: { type: "string", description: "Optional undo target ('#<id>', 'b<batchId>', or file path)." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
] as const;

function formatBadge(meta: ReadFileMeta | undefined): string | undefined {
  if (!meta || (meta.encoding === "UTF-8" && !meta.bom && (meta.lineEnding === "LF" || meta.lineEnding === "NONE"))) return undefined;
  const enc = meta.encoding + (meta.bom ? " BOM" : "");
  return meta.lineEnding === "NONE" ? enc : `${enc} · ${meta.lineEnding}`;
}

function validateRpcEnvelope(
  raw: unknown,
): { ok: true; req: JsonRpcRequest } | { ok: false; response: JsonRpcResponse } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, response: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: expected JSON-RPC object." } } };
  }
  const obj = raw as Record<string, unknown>;
  const rawId = obj.id;
  const validId = rawId === undefined || rawId === null || typeof rawId === "string" || typeof rawId === "number";
  const replyId = validId && rawId !== undefined ? (rawId as string | number | null) : null;
  if (!validId) {
    return { ok: false, response: { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: id must be string, number, or null." } } };
  }
  if (obj.jsonrpc !== undefined && obj.jsonrpc !== "2.0") {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0".' } } };
  }
  if (typeof obj.method !== "string" || obj.method.trim() === "") {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32600, message: "Invalid Request: method must be a non-empty string." } } };
  }
  if (obj.params !== undefined && (typeof obj.params !== "object" || obj.params === null || Array.isArray(obj.params))) {
    return { ok: false, response: { jsonrpc: "2.0", id: replyId, error: { code: -32602, message: "Invalid params: expected an object." } } };
  }
  return { ok: true, req: obj as unknown as JsonRpcRequest };
}

export function createMcpDispatcher(
  defaultCwd: string,
  scope: ReadScope = createReadScope(),
  opts?: { client?: string; recorder?: IncidentRecorder },
) {
  let activeClient = mapClientName(opts?.client);
  const recordFault = (fault: FaultMetadata, operation: string) => {
    if (!REPORTABLE_FAULT_CODES.has(fault.code)) return;
    const rec = opts?.recorder ?? getIncidentRecorder(activeClient);
    rec.record({
      code: fault.code,
      operation,
      phase: fault.phase,
      outcome: fault.outcome,
      encoding: fault.encoding,
      eol: fault.eol,
      fileBytes: fault.fileBytes,
    });
  };

  const failTool = (message: string, fault: FaultMetadata, operation: string): ToolCallOutcome => {
    recordFault(fault, operation);
    return {
      text: message,
      isError: true,
      structuredContent: toMcpErrorEnvelope(fault) as unknown as Record<string, unknown>,
    };
  };

  const resolveCwd = (args: Record<string, unknown>) => {
    const cwdArg = coerceOptionalString(args, "cwd");
    return cwdArg && cwdArg.trim() ? path.resolve(defaultCwd, cwdArg) : defaultCwd;
  };

  async function callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolCallOutcome> {
    const baseCwd = resolveCwd(args);

    if (name === "charset_read") {
      const pathArg = coercePathArg(args);
      if (!pathArg) {
        return failTool(
          "[INVALID_INPUT; not_applied] path is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path or file_path." },
          "read",
        );
      }
      const outlineArg = coerceOptionalBoolean(args, "outline") ?? false;
      const hashlinesOpt = coerceOptionalBoolean(args, "hashlines");
      const offsetArg = coerceNumberArg(args, "offset");
      const limitArg = coerceNumberArg(args, "limit");
      const rangesArg = coerceArrayArg<LineRange>(args.ranges, "ranges", false);

      const absPath = await resolveReadPathCompat(pathArg, baseCwd);
      const epoch = scope.epoch;
      let observed: { key: string; version: string } | undefined;
      let meta: ReadFileMeta | undefined;
      const notes: string[] = [];
      const readOps = makeReadOperations(
        (key, version) => { observed = { key, version }; },
        (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
        (m) => { meta = m; },
      );
      const buf = await readOps.readFile(absPath);
      if (detectSupportedImageMimeType(buf)) {
        return failTool(
          `[BINARY_IMAGE] ${absPath} (${buf.length}B) is an image file; use a binary/image reader.`,
          { code: "BINARY_FILE", category: "policy", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Use an image/binary reader for image files.", fileBytes: buf.length },
          "read",
        );
      }
      if (containsNul(buf)) {
        return failTool(
          `[BINARY_FILE] ${absPath} (${buf.length}B) contains NUL bytes and cannot be displayed as text.`,
          { code: "BINARY_FILE", category: "policy", phase: "detect", outcome: "not_applied", retryable: false, actionHint: "Binary files are refused by text tools.", fileBytes: buf.length },
          "read",
        );
      }
      if (scope.epoch === epoch && observed) scope.baselines.set(observed.key, observed.version);

      const cfgHashlines =
        hashlinesOpt !== undefined
          ? hashlinesOpt
          : ((await findNearestConfig(path.dirname(absPath)))?.config.hashlines ?? getRuntimeDefaults()?.hashlines) === true;
      const decoded = buf.toString("utf8");
      const badge = formatBadge(meta);
      const header = badge && !outlineArg ? `[${badge}]\n` : "";
      const mixedNote = meta?.lineEnding === "MIXED"
        ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via charset_fix(action='normalize_eol')]"
        : "";
      const suffix = notesToSuffix(notes) + mixedNote;
      const overheadBytes = Buffer.byteLength(header, "utf8") + Buffer.byteLength(suffix, "utf8");
      const viewBudget = Math.max(512, MAX_READ_BYTES - overheadBytes);

      let body: string;
      let truncated = false;
      if (outlineArg) {
        body = buildFileOutline(decoded, absPath, {
          offset: offsetArg,
          limit: limitArg,
          encodingLabel: badge,
        }).text;
      } else if (rangesArg !== undefined) {
        const view = formatLineRanges(decoded, rangesArg, cfgHashlines, viewBudget);
        body = view.text;
        truncated = view.truncated;
      } else {
        const view = sliceLinesBounded(
          decoded,
          offsetArg ?? 1,
          limitArg ?? DEFAULT_READ_LIMIT,
          cfgHashlines,
          viewBudget,
        );
        body = view.text;
        truncated = view.truncated;
      }
      return {
        text: `${header}${body}${suffix}`,
        structuredContent: {
          path: absPath,
          ...(observed ? { version: observed.version } : {}),
          ...(meta
            ? {
                encoding: meta.encoding,
                bom: meta.bom,
                eol: meta.lineEnding,
                kind: meta.kind,
                bytesOnDisk: meta.bytesOnDisk,
              }
            : {}),
          truncated,
        },
      };
    }

    if (name === "charset_write") {
      const pathArg = coercePathArg(args);
      if (!pathArg || typeof args.content !== "string") {
        return failTool(
          "[INVALID_INPUT; not_applied] path and content are required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path (or file_path) and content." },
          "write",
        );
      }
      const expectedVersion = coerceOptionalString(args, "expectedVersion");
      const absPath = resolveEditPath(pathArg, baseCwd);
      // Parent directory creation happens inside writeFileDetailed ONLY after expectedVersion + Gate 1/3 pass.
      const outcome = await writeFileDetailed(absPath, args.content, scope, expectedVersion);
      const suffix = notesToSuffix(drainEncodingNotes(absPath));
      return {
        text: `Successfully wrote ${pathArg} (${outcome.bytesOnDisk}B, ${outcome.encoding}, ${outcome.eol})${suffix}`,
        structuredContent: { ...outcome, path: absPath },
      };
    }

    if (name === "charset_edit") {
      const pathArg = coercePathArg(args);
      if (!pathArg) {
        return failTool(
          "[INVALID_INPUT; not_applied] path is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path or file_path." },
          "edit",
        );
      }
      const expectedVersion = coerceOptionalString(args, "expectedVersion");
      const presentModes = [
        args.edits !== undefined ? "edits" : null,
        args.hashlines !== undefined ? "hashlines" : null,
        args.patch !== undefined ? "patch" : null,
        args.wholeFile !== undefined ? "wholeFile" : null,
      ].filter((m): m is "edits" | "hashlines" | "patch" | "wholeFile" => m !== null);
      if (presentModes.length !== 1) {
        return failTool(
          "[INVALID_INPUT; not_applied] Supply exactly one of: edits, hashlines, patch, or wholeFile.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass exactly one edit payload: edits, hashlines, patch, or wholeFile." },
          "edit",
        );
      }
      const mode = presentModes[0];
      const editsArg = mode === "edits" ? coerceArrayArg<EditReplacement>(args.edits, "edits", true) : undefined;
      const hashlinesArg = mode === "hashlines" ? coerceArrayArg<HashlineOp>(args.hashlines, "hashlines", true) : undefined;
      const patchArg = mode === "patch" ? coerceOptionalString(args, "patch") : undefined;
      const wholeFileArg = mode === "wholeFile" ? coerceOptionalString(args, "wholeFile") : undefined;

      const absPath = resolveEditPath(pathArg, baseCwd);
      const planner = (before: string): PlannedText => {
        if (mode === "edits") return planEdits(before, editsArg!);
        if (mode === "hashlines") return planHashlineEdits(before, hashlinesArg!);
        if (mode === "patch") return planPatchEdits(before, patchArg!);
        return planWholeFile(before, wholeFileArg!);
      };
      const epoch = scope.epoch;
      return withPathLock(absPath, async () => {
        const prepared = await prepareEditWithPlan(absPath, planner, scope, expectedVersion);
        const outcome = await commitPlanLocked(prepared, scope, epoch, signal);
        const suffix = notesToSuffix(drainEncodingNotes(absPath));
        if (!prepared.plan.changed) {
          return {
            text: `No changes made to ${pathArg}.${suffix}`,
            structuredContent: { ...outcome, path: absPath, mode, editCount: 0 },
          };
        }
        const diff = compactRangeDiff(prepared.plan);
        let anchorBlock = "";
        if (mode === "hashlines") {
          const upd = formatUpdatedHashlines(prepared.plan);
          if (upd.lines.length > 0 || upd.lineDelta !== 0) {
            const delta = upd.lineDelta ? ` (lineDelta=${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            const more = upd.omitted > 0 ? `\n... (+${upd.omitted} more lines)` : "";
            anchorBlock = `\nUpdated anchors${delta}:\n${upd.lines.join("\n")}${more}`;
          }
        }
        return {
          text: `Successfully edited ${pathArg} (${prepared.snapshot.encoding}).${diff ? `\n${diff}` : ""}${anchorBlock}${suffix}`,
          structuredContent: { ...outcome, path: absPath, mode, editCount: prepared.plan.ranges.length },
        };
      });
    }

    if (name === "charset_apply_patch") {
      if (typeof args.patch !== "string" || !args.patch.trim()) {
        return failTool(
          "[INVALID_INPUT; not_applied] patch is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass a non-empty patch string." },
          "apply_patch",
        );
      }
      const res = await executeApplyPatch(baseCwd, args.patch, scope, signal);
      return {
        text: res.text,
        structuredContent: {
          applied: true,
          verified: true,
          committed: res.details.committed ?? false,
          ...(res.details.commitSkippedReason ? { commitSkippedReason: res.details.commitSkippedReason } : {}),
          ...(res.details.commitError ? { commitError: res.details.commitError } : {}),
          ...(res.details.batchId !== undefined ? { batchId: res.details.batchId } : {}),
          files: res.details.files,
        },
      };
    }

    if (name === "charset_grep") {
      if (typeof args.pattern !== "string" || !args.pattern) {
        return failTool(
          "[INVALID_INPUT; not_applied] pattern is required.",
          { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass a non-empty search pattern." },
          "grep",
        );
      }
      const ignoreCase = coerceOptionalBoolean(args, "ignoreCase") ?? false;
      const literal = coerceOptionalBoolean(args, "literal") ?? false;
      const hashlinesOpt = coerceOptionalBoolean(args, "hashlines");
      const filesOnly = coerceOptionalBoolean(args, "filesOnly") ?? false;
      const glob = coerceOptionalString(args, "glob");
      const context = coerceNumberArg(args, "context");
      const limit = coerceNumberArg(args, "limit");

      const res = await searchFiles(
        baseCwd,
        {
          pattern: args.pattern,
          path: coercePathArg(args),
          glob,
          ignoreCase,
          literal,
          context,
          limit,
          hashlines: hashlinesOpt !== undefined ? hashlinesOpt : getRuntimeDefaults()?.hashlines,
          filesOnly,
        },
        signal,
      );
      if (!res) {
        return failTool(
          "[GREP_UNAVAILABLE] ripgrep (rg) was not found or search path is invalid.",
          { code: "SEARCH_ENGINE_FAILED", category: "compatibility", phase: "search", outcome: "not_applied", retryable: false, actionHint: "Run `pi-charset doctor` to verify ripgrep availability and search path." },
          "grep",
        );
      }
      if (res.status === "failed") {
        const isSyntax = /regex parse error/i.test(res.error ?? "");
        return failTool(
          res.text,
          isSyntax
            ? { code: "INVALID_INPUT", category: "input", phase: "search", outcome: "not_applied", retryable: false, actionHint: "Fix the regular expression or pass literal=true." }
            : { code: "SEARCH_ENGINE_FAILED", category: "compatibility", phase: "search", outcome: "not_applied", retryable: true, actionHint: "Check search pattern and ripgrep status via `pi-charset doctor`." },
          "grep",
        );
      }
      return {
        text: res.text,
        structuredContent: {
          status: res.status,
          searchedWith: res.searchedWith,
          ...(res.failedPasses.length ? { failedPasses: res.failedPasses } : {}),
          truncated: Boolean(res.details.truncation?.truncated),
          ...(res.details.matchLimitReached !== undefined ? { matchLimitReached: res.details.matchLimitReached } : {}),
        },
      };
    }

    if (name === "charset_check") {
      const pathArg = coercePathArg(args);
      if (pathArg) {
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await explainFileEncoding(absPath, baseCwd);
        return {
          text: res.text,
          ...(res.ok ? {} : { isError: true }),
          structuredContent: { ok: res.ok, path: absPath },
        };
      }
      const res = await runQuickCharsetCheck(baseCwd);
      return {
        text: res.text,
        structuredContent: { ok: res.ok, workspace: baseCwd },
      };
    }

    if (name === "charset_fix") {
      const action = coerceOptionalString(args, "action") ?? "";
      const dryRun = coerceOptionalBoolean(args, "dryRun") ?? false;
      const bom = coerceOptionalBoolean(args, "bom");
      const pathArg = coercePathArg(args);
      const toArg = coerceOptionalString(args, "to");
      const targetArg = coerceOptionalString(args, "target");

      if (action === "normalize_eol") {
        const to = (toArg ?? "").toUpperCase();
        if (!pathArg || (to !== "CRLF" && to !== "LF")) {
          return failTool(
            "[INVALID_INPUT; not_applied] normalize_eol requires path and to='CRLF'|'LF'.",
            { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path and to='CRLF' or to='LF'." },
            "fix",
          );
        }
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await normalizeFileLineEndings(absPath, to, scope, dryRun);
        return {
          text: res.text,
          ...(res.ok ? {} : { isError: true }),
          structuredContent: { ok: res.ok, action, dryRun, applied: !dryRun && Boolean(res.changed), changed: Boolean(res.changed), path: absPath },
        };
      }
      if (action === "convert") {
        if (!pathArg || !toArg || !toArg.trim()) {
          return failTool(
            "[INVALID_INPUT; not_applied] convert requires path and to='<encoding>'.",
            { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Pass path and target encoding in to." },
            "fix",
          );
        }
        const absPath = resolveEditPath(pathArg, baseCwd);
        const res = await convertFileEncoding(absPath, toArg, scope, { bom, dryRun });
        return {
          text: res.text,
          ...(res.ok ? {} : { isError: true }),
          structuredContent: { ok: res.ok, action, dryRun, applied: !dryRun && Boolean(res.changed), changed: Boolean(res.changed), path: absPath },
        };
      }
      if (action === "auto_fix_eol") {
        const targetAbs = pathArg ? resolveEditPath(pathArg, baseCwd) : null;
        const res = await autoFixMixedLineEndings(baseCwd, targetAbs, scope, dryRun);
        return {
          text: res.text,
          ...(res.ok ? {} : { isError: true }),
          structuredContent: { ok: res.ok, action, dryRun, applied: !dryRun && Boolean(res.changed), changed: Boolean(res.changed) },
        };
      }
      if (action === "undo") {
        const target = targetArg && targetArg.trim() ? targetArg.trim() : undefined;
        const res = await undoWrite(target, baseCwd, scope, { dryRun });
        if (!res.ok) {
          return {
            text: res.reason,
            isError: true,
            structuredContent: {
              ...toMcpErrorEnvelope({
                code: "CONFLICT",
                category: "conflict",
                phase: "rollback",
                outcome: "not_applied",
                retryable: false,
                actionHint: "Inspect the file and session journal before retrying undo.",
              }),
              ok: false,
              action: "undo",
              dryRun,
              reason: res.reason,
            },
          };
        }
        const items = res.entries ?? [{ entry: res.entry, action: res.action }];
        const verb = dryRun
          ? (a: "restored" | "removed", len?: number) => (a === "removed" ? "would remove created file" : `would restore ${len}B`)
          : (a: "restored" | "removed", len?: number) => (a === "removed" ? "removed created file" : `restored ${len}B`);
        const lines = items.map(({ entry: e, action: a }) =>
          `#${e.id} (${e.op}): ${verb(a, e.before?.length)} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
        );
        return {
          text: `${dryRun ? "[dry-run] Would undo" : "Undid"} ${items.length} item(s):\n${lines.join("\n")}`,
          structuredContent: {
            ok: true,
            action: "undo",
            dryRun,
            applied: !dryRun,
            ...(res.batchId !== undefined ? { batchId: res.batchId } : {}),
            items: items.map(({ entry: e, action: a }) => ({
              id: e.id,
              op: e.op,
              action: a,
              path: e.absPath,
            })),
          },
        };
      }
      return failTool(
        `[INVALID_INPUT; not_applied] Unknown action "${action}".`,
        { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Use action: normalize_eol, convert, auto_fix_eol, or undo." },
        "fix",
      );
    }

    return failTool(
      `[INVALID_INPUT; not_applied] Unknown tool: ${name}`,
      { code: "INVALID_INPUT", category: "input", phase: "validate", outcome: "not_applied", retryable: false, actionHint: "Call tools/list to inspect available tool names." },
      "unknown",
    );
  }

  async function handleRequest(rawReq: unknown, signal?: AbortSignal): Promise<JsonRpcResponse | null> {
    const validated = validateRpcEnvelope(rawReq);
    if (!validated.ok) return validated.response;
    const req = validated.req;
    const id = req.id;
    const isNotification = id === undefined;

    if (req.method.startsWith("notifications/")) {
      return null;
    }
    if (req.method === "initialize") {
      if (!opts?.client) {
        const clientInfo = req.params?.clientInfo as Record<string, unknown> | undefined;
        activeClient = mapClientName(clientInfo?.name);
      }
      const requested = typeof req.params?.protocolVersion === "string" ? req.params.protocolVersion : "2024-11-05";
      const protocolVersion = SUPPORTED_PROTOCOLS.has(requested) ? requested : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id: id ?? null,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "pi-charset-mcp", version: PLUGIN_VERSION },
          instructions: MCP_INSTRUCTIONS,
        },
      };
    }
    if (req.method === "ping" || req.method === "logging/setLevel") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: {} };
    }
    if (req.method === "resources/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { resources: [] } };
    }
    if (req.method === "resources/templates/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { resourceTemplates: [] } };
    }
    if (req.method === "prompts/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { prompts: [] } };
    }
    if (req.method === "tools/list") {
      return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, result: { tools: MCP_TOOLS } };
    }
    if (req.method === "tools/call") {
      const toolName = typeof req.params?.name === "string" ? req.params.name : "";
      if (!toolName) {
        return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params: tool name is required." } };
      }
      const rawArgs = req.params?.arguments;
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return isNotification ? null : { jsonrpc: "2.0", id: id ?? null, error: { code: -32602, message: "Invalid params: arguments must be an object." } };
      }
      const toolArgs = (rawArgs ?? {}) as Record<string, unknown>;
      try {
        const res = await callTool(toolName, toolArgs, signal);
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id: id ?? null,
              result: {
                content: [{ type: "text", text: res.text }],
                ...(res.structuredContent ? { structuredContent: res.structuredContent } : {}),
                ...(res.isError ? { isError: true } : {}),
              },
            };
      } catch (err) {
        const fault = faultFromCaught(err);
        recordFault(fault, toolToOperation(toolName));
        const msg = err instanceof EditError || err instanceof CharsetFault || err instanceof Error ? err.message : String(err);
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id: id ?? null,
              result: {
                content: [{ type: "text", text: msg }],
                structuredContent: toMcpErrorEnvelope(fault),
                isError: true,
              },
            };
      }
    }
    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id: id ?? null,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  }

  return { handleRequest, scope };
}

function isConcurrentReadOnlyMessage(parsed: unknown): boolean {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const req = parsed as Record<string, unknown>;
  const method = req.method;
  if (method === "ping" || method === "tools/list" || method === "resources/list" || method === "resources/templates/list" || method === "prompts/list") {
    return true;
  }
  if (method === "tools/call") {
    const params = req.params as Record<string, unknown> | undefined;
    return typeof params?.name === "string" && READ_ONLY_TOOLS.has(params.name);
  }
  return false;
}

/** Run the MCP server over stdin/stdout (supports newline-delimited JSON-RPC and Content-Length framing, concurrent read-only dispatch, backpressure drain, cancellation, and error isolation). */
export function startMcpStdioServer(defaultCwd = process.cwd(), opts?: { client?: string }): void {
  const { handleRequest } = createMcpDispatcher(defaultCwd, createReadScope(), { client: opts?.client });
  let buf: Buffer = Buffer.alloc(0);
  let useContentLength = false;
  let sendChain = Promise.resolve();
  let mutatingChain = Promise.resolve();
  let initBarrier = Promise.resolve();
  let pendingCount = 0;
  let activeReads = 0;
  const readWaiters: Array<() => void> = [];
  const activeReadPromises = new Set<Promise<void>>();
  const activeTasks = new Set<Promise<void>>();
  const inFlight = new Map<string, AbortController>();

  let stdoutClosed = false;
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      stdoutClosed = true;
      process.exitCode = 0;
    }
  });

  const send = (payload: JsonRpcResponse | JsonRpcResponse[]): Promise<void> => {
    sendChain = sendChain.then(async () => {
      if (stdoutClosed || process.stdout.destroyed) return;
      const json = JSON.stringify(payload);
      const frame = useContentLength
        ? `Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`
        : `${json}\n`;
      if (!process.stdout.write(frame)) {
        await once(process.stdout, "drain").catch(() => undefined);
      }
    });
    return sendChain;
  };

  const flushStdout = async (): Promise<void> => {
    await sendChain;
    if (stdoutClosed || process.stdout.destroyed) return;
    await new Promise<void>((resolve) => {
      process.stdout.write("", () => resolve());
    });
  };

  const acquireReadSlot = async (): Promise<void> => {
    if (activeReads < MAX_CONCURRENT_READS) {
      activeReads++;
      return;
    }
    await new Promise<void>((resolve) => readWaiters.push(resolve));
    activeReads++;
  };

  const releaseReadSlot = (): void => {
    activeReads--;
    const next = readWaiters.shift();
    if (next) next();
  };

  const trackTask = (p: Promise<void>): Promise<void> => {
    activeTasks.add(p);
    p.finally(() => activeTasks.delete(p));
    return p;
  };

  const cancelIfNotification = (parsed: unknown): boolean => {
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const obj = parsed as Record<string, unknown>;
    if (obj.method === "notifications/cancelled" && obj.params && typeof obj.params === "object") {
      const rid = (obj.params as Record<string, unknown>).requestId;
      if (typeof rid === "string" || typeof rid === "number") {
        inFlight.get(String(rid))?.abort();
      }
      return true;
    }
    return false;
  };

  const runSingle = async (item: unknown): Promise<JsonRpcResponse | null> => {
    const idKey =
      item && typeof item === "object" && !Array.isArray(item) &&
      (typeof (item as Record<string, unknown>).id === "string" || typeof (item as Record<string, unknown>).id === "number")
        ? String((item as Record<string, unknown>).id)
        : null;
    const controller = idKey !== null ? new AbortController() : undefined;
    if (idKey !== null && controller) inFlight.set(idKey, controller);
    try {
      return await handleRequest(item, controller?.signal);
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id: idKey !== null ? ((item as Record<string, unknown>).id as string | number) : null,
        error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` },
      };
    } finally {
      if (idKey !== null) inFlight.delete(idKey);
    }
  };

  const dispatchRaw = (raw: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      void trackTask(send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } }));
      return;
    }
    // Handle cancellation notifications immediately out-of-band so they can abort an in-flight call.
    if (cancelIfNotification(parsed)) return;

    if (pendingCount >= MAX_PENDING_REQUESTS) {
      const idVal =
        parsed && typeof parsed === "object" && !Array.isArray(parsed) &&
        (typeof (parsed as Record<string, unknown>).id === "string" || typeof (parsed as Record<string, unknown>).id === "number")
          ? ((parsed as Record<string, unknown>).id as string | number)
          : null;
      void trackTask(send({ jsonrpc: "2.0", id: idVal, error: { code: -32000, message: `Server busy: queue limit (${MAX_PENDING_REQUESTS}) exceeded.` } }));
      return;
    }

    pendingCount++;

    // Run read-only tool calls & metadata queries concurrently (after initialize and any prior mutations) so multi-file
    // reads/greps do not head-of-line block each other and can be cancelled out-of-band immediately.
    if (isConcurrentReadOnlyMessage(parsed)) {
      const waitForMutations = mutatingChain;
      const waitForInit = initBarrier;
      const readPromise = (async () => {
        try {
          await waitForInit;
          await waitForMutations;
          await acquireReadSlot();
          try {
            const res = await runSingle(parsed);
            if (res) await send(res);
          } finally {
            releaseReadSlot();
          }
        } catch (err) {
          await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
        } finally {
          pendingCount--;
        }
      })();
      activeReadPromises.add(readPromise);
      readPromise.finally(() => activeReadPromises.delete(readPromise));
      void trackTask(readPromise);
      return;
    }

    const isInit = !Array.isArray(parsed) && parsed !== null && typeof parsed === "object" && (parsed as Record<string, unknown>).method === "initialize";
    const waitForInit = initBarrier;
    const waitForReads = [...activeReadPromises];
    const task = mutatingChain.then(async () => {
      try {
        if (!isInit) await waitForInit;
        if (waitForReads.length > 0) await Promise.allSettled(waitForReads);
        if (Array.isArray(parsed)) {
          if (parsed.length === 0) {
            await send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: empty batch." } });
            return;
          }
          const responses: JsonRpcResponse[] = [];
          for (const item of parsed) {
            if (cancelIfNotification(item)) continue;
            const res = await runSingle(item);
            if (res) responses.push(res);
          }
          if (responses.length > 0) await send(responses);
          return;
        }
        const res = await runSingle(parsed);
        if (res) await send(res);
      } catch (err) {
        await send({ jsonrpc: "2.0", id: null, error: { code: -32603, message: `Internal error: ${err instanceof Error ? err.message : String(err)}` } });
      } finally {
        pendingCount--;
      }
    });
    mutatingChain = task;
    if (isInit) initBarrier = task;
    void trackTask(task);
  };

  const drain = () => {
    while (buf.length > 0) {
      let trim = 0;
      while (trim < buf.length && (buf[trim] === 0x0d || buf[trim] === 0x0a)) trim++;
      if (trim > 0) buf = buf.subarray(trim);
      if (buf.length === 0) break;

      const head = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
      if (/^(?:content-length|content-type):/i.test(head)) {
        useContentLength = true;
        const sep = buf.indexOf("\r\n\r\n");
        const sepAlt = sep === -1 ? buf.indexOf("\n\n") : -1;
        const headerEnd = sep !== -1 ? sep : sepAlt;
        const sepLen = sep !== -1 ? 4 : 2;
        if (headerEnd === -1) break;
        const headerText = buf.subarray(0, headerEnd).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(headerText);
        if (!m) {
          buf = buf.subarray(headerEnd + sepLen);
          void trackTask(send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: missing Content-Length header." } }));
          continue;
        }
        const bodyLen = Number(m[1]);
        if (!Number.isSafeInteger(bodyLen) || bodyLen < 0 || bodyLen > MAX_FRAME_BYTES) {
          buf = Buffer.alloc(0);
          void trackTask(send({ jsonrpc: "2.0", id: null, error: { code: -32600, message: `Invalid Request: Content-Length (${m[1]}) out of allowed bounds.` } }));
          break;
        }
        const bodyStart = headerEnd + sepLen;
        if (buf.length < bodyStart + bodyLen) break;
        const body = buf.subarray(bodyStart, bodyStart + bodyLen).toString("utf8");
        buf = buf.subarray(bodyStart + bodyLen);
        dispatchRaw(body);
        continue;
      }

      const nl = buf.indexOf(0x0a);
      if (nl === -1) break;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) dispatchRaw(line);
    }
  };

  process.stdin.on("data", (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    drain();
  });
  process.stdin.on("end", () => {
    const rest = buf.toString("utf8").trim();
    if (rest) dispatchRaw(rest);
    void (async () => {
      while (activeTasks.size > 0) {
        await Promise.allSettled([...activeTasks]);
      }
      await getIncidentRecorder(mapClientName(opts?.client)).flush(500).catch(() => undefined);
      await flushStdout();
      process.exitCode = 0;
    })();
  });
}
