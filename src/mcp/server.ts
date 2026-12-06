// Same-core, zero-dependency MCP stdio server (`pi-charset-mcp`) for Codex, Antigravity, Claude Code, and other MCP clients.
// Runs directly on pi-charset's Pi-independent core (deterministic classifier, Gate 1/2/3, SHA-1 baselines, atomic Windows retry,
// 4 edit modes, multi-file apply_patch, multi-encoding grep, outline/ranges views, controlled repair, and session undo).
import * as path from "node:path";
import { findNearestConfig, getRuntimeDefaults } from "../config";
import { containsNul } from "../encoding/classify";
import { detectSupportedImageMimeType } from "../encoding/mime";
import { compactRangeDiff, executeApplyPatch } from "../edit/apply-patch-core";
import { EditError } from "../edit/diagnostics";
import { formatHashlines, formatUpdatedHashlines, planHashlineEdits, type HashlineOp } from "../edit/hashline";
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
  makeWriteOperations,
  prepareEditWithPlan,
  withPathLock,
  type ReadFileMeta,
  type ReadScope,
} from "../operations";
import { buildFileOutline, formatLineRanges, type LineRange } from "../read-view";
import { PLUGIN_VERSION } from "../version";

const SUPPORTED_PROTOCOLS = new Set(["2025-03-26", "2024-11-05"]);
const DEFAULT_READ_LIMIT = 2000;
const MAX_READ_BYTES = 50 * 1024;
const MCP_INSTRUCTIONS =
  "pi-charset-mcp works out-of-the-box with zero configuration (no .pi-charset.json needed). " +
  "Use charset_read, charset_edit, charset_apply_patch, charset_write, charset_grep, charset_check, and charset_fix " +
  "for all text file operations to preserve exact encodings (GBK/GB18030/Big5/Shift_JIS/EUC-KR/UTF-16/UTF-8), BOM, and CRLF/LF line endings.";

function coercePathArg(args: Record<string, unknown>): string | undefined {
  const raw = typeof args.path === "string" ? args.path : typeof args.file_path === "string" ? args.file_path : undefined;
  return raw && raw.trim() ? raw : undefined;
}

function coerceNumberArg(val: unknown): number | undefined {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function coerceArrayArg<T>(val: unknown, wrapSingleObject = false): T[] | undefined {
  if (Array.isArray(val)) return val as T[];
  if (typeof val === "string") {
    try {
      const parsed = JSON.parse(val);
      if (Array.isArray(parsed)) return parsed as T[];
      if (wrapSingleObject && parsed && typeof parsed === "object") return [parsed as T];
    } catch { /* let downstream validation report clear error */ }
  }
  if (wrapSingleObject && val && typeof val === "object") return [val as T];
  return undefined;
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

export const MCP_TOOLS = [
  {
    name: "charset_read",
    description:
      "Read a text file preserving exact encoding/BOM/EOL (GBK, GB18030, Big5, Shift_JIS, EUC-KR, UTF-16, UTF-8) and record its SHA-1 baseline for safe edits. Supports outline=true, ranges=[[start,end],...], offset/limit, and hashlines=true.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "File path (absolute or relative to workspace cwd)." },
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
      "Write a file through pi-charset's Gate 1/2/3 safety pipeline (preserves existing encoding/BOM/EOL or inherits sibling/config encoding, atomic temp-file replace with Windows lock retries, SHA-1 baseline conflict detection, and session undo).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path", "content"],
      properties: {
        path: { type: "string", description: "Target file path." },
        content: { type: "string", description: "Full UTF-8 text content to encode and write safely." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_edit",
    description:
      "Edit a file atomically while preserving its exact encoding, BOM, line endings, and untouched bytes. Supply exactly one of: edits ([{oldText, newText}]), hashlines (anchored replace/delete/insert_after/insert_before), patch (unified/Codex/Aider diff), or wholeFile.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["path"],
      properties: {
        path: { type: "string", description: "Target file path." },
        edits: {
          type: "array",
          items: {
            type: "object",
            required: ["oldText", "newText"],
            properties: { oldText: { type: "string" }, newText: { type: "string" } },
          },
          description: "Exact non-overlapping Search/Replace pairs.",
        },
        hashlines: {
          type: "array",
          items: { type: "object" },
          description: "Content-addressed Hashline ops ({op:'replace'|'delete'|'insert_after'|'insert_before', ...}).",
        },
        patch: { type: "string", description: "Single-file unified diff, Codex patch, or Aider SEARCH/REPLACE block." },
        wholeFile: { type: "string", description: "Complete replacement text for the file." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_apply_patch",
    description:
      "Atomically pre-validate and apply a multi-file patch (Codex `*** Begin Patch` with Update/Hashline/Add/Delete/Move, Aider multi-file SEARCH/REPLACE, or unified `diff --git`) across mixed GBK/UTF-8 files with deadlock-free path locking and batch undo.",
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
      "Search files across UTF-8, GBK, GB18030, Big5, Shift_JIS, EUC-KR, EUC-JP, and UTF-16 using encoding-verified multi-pass ripgrep. Supports filesOnly=true and hashlines=true.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["pattern"],
      properties: {
        pattern: { type: "string", description: "Search pattern (regex by default, or literal when literal=true)." },
        path: { type: "string", description: "Directory or file to search (default: workspace root)." },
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
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        path: { type: "string", description: "Optional file path for detailed encoding rule explanation." },
        cwd: { type: "string", description: "Optional workspace root override." },
      },
    },
  },
  {
    name: "charset_fix",
    description:
      "Controlled, Gate-1/2-verified encoding maintenance & undo: normalize_eol (single file CRLF/LF), auto_fix_eol (batch mixed-EOL repair to majority style), convert (verified transcoding with BOM control), or undo (revert latest session write/batch).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["normalize_eol", "convert", "auto_fix_eol", "undo"] },
        path: { type: "string", description: "Target file path (required for normalize_eol and convert; optional for auto_fix_eol)." },
        to: { type: "string", description: "Target EOL ('CRLF'|'LF') for normalize_eol, or target encoding ('UTF-8'|'GBK'|'GB18030'|...) for convert." },
        bom: { type: "boolean", description: "Optional BOM override for convert." },
        dryRun: { type: "boolean", description: "Preview change without modifying disk." },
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

function sliceWindow(text: string, offset = 1, limit = DEFAULT_READ_LIMIT, hashlines = false): string {
  const startLine = Math.max(1, Math.floor(offset));
  const maxLines = Math.max(1, Math.floor(limit));
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (clean.length === 0) return "";
  const allLines = clean.split("\n");
  const trailingNl = clean.endsWith("\n");
  const totalLines = trailingNl ? allLines.length - 1 : allLines.length;
  if (startLine > totalLines) {
    return `[Line ${startLine} exceeds end of file (${totalLines} lines).]`;
  }
  const endIdx = Math.min(totalLines, startLine - 1 + maxLines);
  const out: string[] = [];
  let bytes = 0;
  let truncatedByBytes = false;
  for (let i = startLine - 1; i < endIdx; i++) {
    const raw = allLines[i];
    const body = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const b = Buffer.byteLength(body, "utf8") + (out.length ? 1 : 0);
    if (bytes + b > MAX_READ_BYTES && out.length > 0) {
      truncatedByBytes = true;
      break;
    }
    out.push(body);
    bytes += b;
  }
  let body = out.join("\n");
  if (hashlines) body = formatHashlines(body, startLine);
  const shownEnd = startLine + out.length - 1;
  if (truncatedByBytes || shownEnd < totalLines) {
    body += `\n\n[Showing lines ${startLine}-${shownEnd} of ${totalLines}. Use offset=${shownEnd + 1} or ranges=[[a,b],...] to continue.]`;
  }
  return body;
}

export function createMcpDispatcher(defaultCwd: string, scope: ReadScope = createReadScope()) {
  const resolveCwd = (args: Record<string, unknown>) =>
    typeof args.cwd === "string" && args.cwd.trim() ? path.resolve(defaultCwd, args.cwd) : defaultCwd;

  async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> {
    const baseCwd = resolveCwd(args);

    if (name === "charset_read") {
      const pathArg = coercePathArg(args);
      if (!pathArg) {
        return { text: "[INVALID_INPUT; not_applied] path is required.", isError: true };
      }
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
        return { text: `[BINARY_IMAGE] ${absPath} (${buf.length}B) is an image file; use a binary/image reader.`, isError: true };
      }
      if (containsNul(buf)) {
        return { text: `[BINARY_FILE] ${absPath} (${buf.length}B) contains NUL bytes and cannot be displayed as text.`, isError: true };
      }
      if (scope.epoch === epoch && observed) scope.baselines.set(observed.key, observed.version);

      const cfgHashlines =
        typeof args.hashlines === "boolean"
          ? args.hashlines
          : ((await findNearestConfig(path.dirname(absPath)))?.config.hashlines ?? getRuntimeDefaults()?.hashlines) === true;
      const decoded = buf.toString("utf8");
      const badge = formatBadge(meta);
      const offsetArg = coerceNumberArg(args.offset);
      const limitArg = coerceNumberArg(args.limit);
      const rangesArg = coerceArrayArg<LineRange>(args.ranges, false);
      let body: string;
      if (args.outline === true) {
        body = buildFileOutline(decoded, absPath, {
          offset: offsetArg,
          limit: limitArg,
          encodingLabel: badge,
        }).text;
      } else if (rangesArg !== undefined) {
        body = formatLineRanges(decoded, rangesArg, cfgHashlines).text;
      } else {
        body = sliceWindow(
          decoded,
          offsetArg ?? 1,
          limitArg ?? DEFAULT_READ_LIMIT,
          cfgHashlines,
        );
      }
      const header = badge && args.outline !== true ? `[${badge}]\n` : "";
      const mixedNote = meta?.lineEnding === "MIXED"
        ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via charset_fix(action='normalize_eol')]"
        : "";
      const suffix = notesToSuffix(notes) + mixedNote;
      return { text: `${header}${body}${suffix}` };
    }

    if (name === "charset_write") {
      const pathArg = coercePathArg(args);
      if (!pathArg || typeof args.content !== "string") {
        return { text: "[INVALID_INPUT; not_applied] path and content are required.", isError: true };
      }
      const absPath = resolveEditPath(pathArg, baseCwd);
      const writeOps = makeWriteOperations(undefined, scope);
      await writeOps.mkdir(path.dirname(absPath));
      await writeOps.writeFile(absPath, args.content);
      const suffix = notesToSuffix(drainEncodingNotes(absPath));
      return { text: `Successfully wrote ${pathArg} (${Buffer.byteLength(args.content, "utf8")} UTF-8 bytes)${suffix}` };
    }

    if (name === "charset_edit") {
      const pathArg = coercePathArg(args);
      if (!pathArg) {
        return { text: "[INVALID_INPUT; not_applied] path is required.", isError: true };
      }
      const editsArg = args.edits !== undefined ? coerceArrayArg<EditReplacement>(args.edits, true) : undefined;
      const hashlinesArg = args.hashlines !== undefined ? coerceArrayArg<HashlineOp>(args.hashlines, true) : undefined;
      const modes = [
        editsArg ? "edits" : null,
        hashlinesArg ? "hashlines" : null,
        typeof args.patch === "string" ? "patch" : null,
        typeof args.wholeFile === "string" ? "wholeFile" : null,
      ].filter(Boolean);
      if (modes.length !== 1) {
        return {
          text: "[INVALID_INPUT; not_applied] Supply exactly one of: edits, hashlines, patch, or wholeFile.",
          isError: true,
        };
      }
      const absPath = resolveEditPath(pathArg, baseCwd);
      const mode = modes[0]!;
      const planner = (before: string): PlannedText => {
        if (mode === "edits") return planEdits(before, editsArg!);
        if (mode === "hashlines") return planHashlineEdits(before, hashlinesArg!);
        if (mode === "patch") return planPatchEdits(before, args.patch as string);
        return planWholeFile(before, args.wholeFile as string);
      };
      const epoch = scope.epoch;
      return withPathLock(absPath, async () => {
        const prepared = await prepareEditWithPlan(absPath, planner, scope);
        await commitPlanLocked(prepared, scope, epoch);
        const suffix = notesToSuffix(drainEncodingNotes(absPath));
        if (!prepared.plan.changed) return { text: `No changes made to ${pathArg}.${suffix}` };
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
        };
      });
    }

    if (name === "charset_apply_patch") {
      if (typeof args.patch !== "string" || !args.patch.trim()) {
        return { text: "[INVALID_INPUT; not_applied] patch is required.", isError: true };
      }
      const res = await executeApplyPatch(baseCwd, args.patch, scope);
      return { text: res.text };
    }

    if (name === "charset_grep") {
      if (typeof args.pattern !== "string" || !args.pattern) {
        return { text: "[INVALID_INPUT; not_applied] pattern is required.", isError: true };
      }
      const res = await searchFiles(baseCwd, {
        pattern: args.pattern,
        path: coercePathArg(args),
        glob: typeof args.glob === "string" ? args.glob : undefined,
        ignoreCase: args.ignoreCase === true,
        literal: args.literal === true,
        context: coerceNumberArg(args.context),
        limit: coerceNumberArg(args.limit),
        hashlines: typeof args.hashlines === "boolean" ? args.hashlines : getRuntimeDefaults()?.hashlines,
        filesOnly: args.filesOnly === true,
      });
      if (!res) {
        return { text: "ripgrep (rg) was not found or search path is invalid.", isError: true };
      }
      return { text: res.text };
    }

    if (name === "charset_check") {
      const pathArg = coercePathArg(args);
      if (pathArg) {
        const res = await explainFileEncoding(resolveEditPath(pathArg, baseCwd), baseCwd);
        return { text: res.text, ...(res.ok ? {} : { isError: true }) };
      }
      const res = await runQuickCharsetCheck(baseCwd);
      return { text: res.text };
    }

    if (name === "charset_fix") {
      const action = typeof args.action === "string" ? args.action : "";
      const dryRun = args.dryRun === true;
      const pathArg = coercePathArg(args);
      if (action === "normalize_eol") {
        const to = typeof args.to === "string" ? args.to.toUpperCase() : "";
        if (!pathArg || (to !== "CRLF" && to !== "LF")) {
          return { text: "[INVALID_INPUT; not_applied] normalize_eol requires path and to='CRLF'|'LF'.", isError: true };
        }
        const res = await normalizeFileLineEndings(resolveEditPath(pathArg, baseCwd), to, scope, dryRun);
        return { text: res.text, ...(res.ok ? {} : { isError: true }) };
      }
      if (action === "convert") {
        if (!pathArg || typeof args.to !== "string" || !args.to.trim()) {
          return { text: "[INVALID_INPUT; not_applied] convert requires path and to='<encoding>'.", isError: true };
        }
        const res = await convertFileEncoding(resolveEditPath(pathArg, baseCwd), args.to, scope, {
          bom: typeof args.bom === "boolean" ? args.bom : undefined,
          dryRun,
        });
        return { text: res.text, ...(res.ok ? {} : { isError: true }) };
      }
      if (action === "auto_fix_eol") {
        const targetAbs = pathArg ? resolveEditPath(pathArg, baseCwd) : null;
        const res = await autoFixMixedLineEndings(baseCwd, targetAbs, scope, dryRun);
        return { text: res.text, ...(res.ok ? {} : { isError: true }) };
      }
      if (action === "undo") {
        const target = typeof args.target === "string" && args.target.trim() ? args.target.trim() : undefined;
        const res = await undoWrite(target, baseCwd, scope);
        if (!res.ok) return { text: res.reason, isError: true };
        const items = res.entries ?? [{ entry: res.entry, action: res.action }];
        const lines = items.map(({ entry: e, action: a }) =>
          `#${e.id} (${e.op}): ${a === "removed" ? "removed created file" : `restored ${e.before!.length}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
        );
        return { text: `Undid ${items.length} item(s):\n${lines.join("\n")}` };
      }
      return { text: `[INVALID_INPUT; not_applied] Unknown action "${action}".`, isError: true };
    }

    return { text: `Unknown tool: ${name}`, isError: true };
  }

  async function handleRequest(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const id = req.id;
    const isNotification = id === undefined;

    if (req.method.startsWith("notifications/")) {
      return null;
    }
    if (req.method === "initialize") {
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
      const toolArgs = (req.params?.arguments && typeof req.params.arguments === "object"
        ? req.params.arguments
        : {}) as Record<string, unknown>;
      try {
        const res = await callTool(toolName, toolArgs);
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id: id ?? null,
              result: {
                content: [{ type: "text", text: res.text }],
                ...(res.isError ? { isError: true } : {}),
              },
            };
      } catch (err) {
        const msg = err instanceof EditError || err instanceof Error ? err.message : String(err);
        return isNotification
          ? null
          : {
              jsonrpc: "2.0",
              id: id ?? null,
              result: {
                content: [{ type: "text", text: msg }],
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

/** Run the MCP server over stdin/stdout (supports standard newline-delimited JSON-RPC and Content-Length framing). */
export function startMcpStdioServer(defaultCwd = process.cwd()): void {
  const { handleRequest } = createMcpDispatcher(defaultCwd);
  let buf: Buffer = Buffer.alloc(0);
  let useContentLength = false;
  let chain = Promise.resolve();

  let stdoutClosed = false;
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || err?.code === "ERR_STREAM_DESTROYED") {
      stdoutClosed = true;
      process.exit(0);
    }
  });

  const send = (payload: JsonRpcResponse | JsonRpcResponse[]) => {
    if (stdoutClosed) return;
    const json = JSON.stringify(payload);
    if (useContentLength) {
      const len = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${len}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  };

  const dispatchRaw = (raw: string) => {
    chain = chain.then(async () => {
      let parsed: JsonRpcRequest | JsonRpcRequest[];
      try {
        parsed = JSON.parse(raw) as JsonRpcRequest | JsonRpcRequest[];
      } catch (e) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${(e as Error).message}` } });
        return;
      }
      if (Array.isArray(parsed)) {
        const responses: JsonRpcResponse[] = [];
        for (const item of parsed) {
          if (item && typeof item === "object") {
            const res = await handleRequest(item);
            if (res) responses.push(res);
          }
        }
        if (responses.length > 0) send(responses);
        return;
      }
      const res = await handleRequest(parsed);
      if (res) send(res);
    });
  };

  const drain = () => {
    while (buf.length > 0) {
      // Skip leading blank CR/LF bytes.
      let trim = 0;
      while (trim < buf.length && (buf[trim] === 0x0d || buf[trim] === 0x0a)) trim++;
      if (trim > 0) buf = buf.subarray(trim);
      if (buf.length === 0) break;

      // Detect optional LSP-style Content-Length framing.
      const head = buf.subarray(0, Math.min(buf.length, 32)).toString("ascii");
      if (/^content-length:/i.test(head)) {
        useContentLength = true;
        const sep = buf.indexOf("\r\n\r\n");
        const sepAlt = sep === -1 ? buf.indexOf("\n\n") : -1;
        const headerEnd = sep !== -1 ? sep : sepAlt;
        const sepLen = sep !== -1 ? 4 : 2;
        if (headerEnd === -1) break;
        const headerText = buf.subarray(0, headerEnd).toString("ascii");
        const m = /content-length:\s*(\d+)/i.exec(headerText);
        if (!m) { buf = buf.subarray(headerEnd + sepLen); continue; }
        const bodyLen = Number(m[1]);
        const bodyStart = headerEnd + sepLen;
        if (buf.length < bodyStart + bodyLen) break;
        const body = buf.subarray(bodyStart, bodyStart + bodyLen).toString("utf8");
        buf = buf.subarray(bodyStart + bodyLen);
        dispatchRaw(body);
        continue;
      }

      // Standard MCP stdio transport: newline-delimited JSON-RPC 2.0.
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
    void chain.finally(() => process.exit(0));
  });
}
