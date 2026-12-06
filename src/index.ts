import * as path from "node:path";
import { Type } from "typebox";
import * as piHost from "@earendil-works/pi-coding-agent";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createBashToolDefinition,
  createLocalBashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  makeReadOperations,
  makeWriteOperations,
  createReadScope,
  clearReadBaselines,
} from "./operations";
import { createEncodingGrepDefinition } from "./grep";
import { createCharsetEditDefinition, resolveEditPath, resolveReadPathCompat } from "./edit/tool";
import { createApplyPatchDefinition } from "./edit/apply-patch";
import { formatHashlines } from "./edit/hashline";
import { buildFileOutline, formatLineRanges, type LineRange } from "./read-view";
import { clearConfigCache, findNearestConfig, shellRuleFor, CONFIG_FILENAME } from "./config";
import { clearClassifyCache, containsNul } from "./encoding/classify";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { readPiShellSettings } from "./pi-settings";
import { makeTranscodingShellOperations, _resetOsEncodingCache } from "./shell";
import { evaluateShellGuard } from "./shell-guard";
import { systemNoteFor } from "./sysnote";
import { clearEncodingNotes, drainEncodingNotes, drainShellNotes, pushEncodingNote, notesToSuffix } from "./notify";
import { runCharsetInit, runCharsetScan, PRESET_TEMPLATES } from "./scaffold";
import { journalEntries, undoWrite, UNDO_USAGE } from "./journal";
import { PLUGIN_VERSION } from "./version";

// Pi 0.84 has the Bash API but does not export a separate PowerShell tool.
const powerShellHost = piHost as typeof piHost & {
  createPowerShellToolDefinition?: typeof createBashToolDefinition;
  createLocalPowerShellOperations?: typeof createLocalBashOperations;
};

type AnyText = { type: "text"; text: string };
type AnyContentPart = AnyText | { type: "image"; data: string; mimeType: string };

/** Mirror Pi's native `toReadOutput` so programmatic/codemode callers always receive up-to-date `structuredContent`. */
function toReadStructuredContent(content: readonly AnyContentPart[]): { content: string; images?: { data: string; mimeType: string }[] } {
  const texts: string[] = [];
  const images: { data: string; mimeType: string }[] = [];
  for (const part of content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image") images.push({ data: part.data, mimeType: part.mimeType });
  }
  return images.length > 0 ? { content: texts.join("\n"), images } : { content: texts.join("\n") };
}

function normalizeReadArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return raw as undefined;
  const copy = { ...(raw as Record<string, unknown>) };
  if ("file_path" in copy && copy.path === undefined) copy.path = copy.file_path;
  if (typeof copy.ranges === "string") {
    try {
      const parsed = JSON.parse(copy.ranges);
      if (Array.isArray(parsed)) copy.ranges = parsed;
    } catch { /* Preserve invalid string so normalizeLineRanges reports a clear error. */ }
  }
  return copy;
}

function normalizeWriteArgs(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return raw as undefined;
  const copy = { ...(raw as Record<string, unknown>) };
  if ("file_path" in copy && copy.path === undefined) copy.path = copy.file_path;
  return copy;
}

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();

  const scope = createReadScope();
  const read = createReadToolDefinition(cwd);
  const readParams = Type.Object({
    path: Type.String(),
    offset: Type.Optional(Type.Number({ description: "1-based start line" })),
    limit: Type.Optional(Type.Number({ description: "Max lines" })),
    ranges: Type.Optional(
      Type.Array(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 }), {
        description: "[[start,end],...] 1-based line slices",
      }),
    ),
    outline: Type.Optional(Type.Boolean({ description: "Symbols with <line>:<2-hex>| anchors" })),
    hashlines: Type.Optional(Type.Boolean({ description: "Add <line>:<2-hex>| anchors" })),
  });
  pi.registerTool({
    ...read,
    description:
      "Read a text or image file (encoding-aware). Use outline=true or ranges=[[a,b],...] on large files; hashlines=true for edit anchors.",
    promptSnippet: "Read files (outline, ranges, hashlines, multi-encoding)",
    promptGuidelines: undefined,
    parameters: readParams as unknown as typeof read.parameters,
    prepareArguments: normalizeReadArgs as unknown as typeof read.prepareArguments,
    async execute(...args: Parameters<typeof read.execute>) {
      const epoch = scope.epoch;
      let observed: { key: string; version: string } | undefined;
      const notes: string[] = [];
      const readOps = makeReadOperations(
        (key, version) => { observed = { key, version }; },
        (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
      );
      const rawInput = normalizeReadArgs(args[1]) as {
        path?: string;
        offset?: number;
        limit?: number;
        ranges?: LineRange[];
        outline?: boolean;
        hashlines?: boolean;
      } | undefined;
      const baseCwd = args[4]?.cwd || cwd;
      const absPath = typeof rawInput?.path === "string" ? await resolveReadPathCompat(rawInput.path, baseCwd) : null;
      const cfgHashlines = rawInput?.hashlines !== undefined
        ? rawInput.hashlines
        : (await findNearestConfig(absPath ? path.dirname(absPath) : baseCwd))?.config.hashlines === true;

      // Token-efficient views (`outline` or multi-range `ranges`) run in one encoding-safe pass without Pi's full-slice overhead.
      if (absPath && (rawInput?.outline === true || rawInput?.ranges !== undefined)) {
        if (args[2]?.aborted) throw new Error("Operation aborted");
        const buf = await readOps.readFile(absPath);
        if (args[2]?.aborted) throw new Error("Operation aborted");
        if (!detectSupportedImageMimeType(buf) && !containsNul(buf)) {
          if (!args[2]?.aborted && scope.epoch === epoch && observed) {
            scope.baselines.set(observed.key, observed.version);
          }
          const decoded = buf.toString("utf-8");
          const view = rawInput.outline === true
            ? buildFileOutline(decoded, absPath)
            : formatLineRanges(decoded, rawInput.ranges!, cfgHashlines);
          const suffix = notesToSuffix(notes);
          const text = suffix ? view.text + suffix : view.text;
          const content = [{ type: "text" as const, text }];
          return {
            content,
            details: undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

      const call = createReadToolDefinition(baseCwd, { operations: readOps });
      const callArgs = (rawInput !== undefined ? [args[0], rawInput, args[2], args[3], args[4]] : args) as Parameters<typeof read.execute>;
      const result = await call.execute(...callArgs);
      if (!args[2]?.aborted && scope.epoch === epoch && observed && result.content.some((part) => part.type === "text")) {
        scope.baselines.set(observed.key, observed.version);
      }
      let content = result.content;
      const firstLineExceeded = (result.details as { truncation?: { firstLineExceedsLimit?: boolean } } | undefined)?.truncation?.firstLineExceedsLimit === true;
      if (cfgHashlines && !firstLineExceeded && content.length > 0 && content[0].type === "text") {
        const startLine = rawInput?.offset && rawInput.offset >= 1 ? Math.floor(rawInput.offset) : 1;
        const rawText = content[0].text;
        // Preserve Pi's trailing read footers ("\n\n[Showing lines ...]" or "\n\n[N more lines in file. ...]")
        // verbatim without hash-tagging them.
        const footerMatch = /\n\n\[(?:Showing lines |\d+ more lines in file\.|Line \d+ exceeds |Output truncated)[^\n]*\]$/.exec(rawText);
        const annotated = footerMatch
          ? formatHashlines(rawText.slice(0, footerMatch.index), startLine) + rawText.slice(footerMatch.index)
          : formatHashlines(rawText, startLine);
        content = [{ ...content[0], text: annotated }, ...content.slice(1)];
      }
      const suffix = notesToSuffix(notes);
      const finalContent = suffix ? [...content, { type: "text" as const, text: suffix }] : content;
      return {
        ...result,
        content: finalContent,
        structuredContent: toReadStructuredContent(finalContent as AnyContentPart[]),
      };
    },
  });
  const writeOps = makeWriteOperations(undefined, scope);
  const writeDef = createWriteToolDefinition(cwd, { operations: writeOps });
  const writeParams = Type.Object({
    path: Type.String(),
    content: Type.String(),
  });
  pi.registerTool({
    ...writeDef,
    description: "Write a file (creates parent dirs; preserves encoding/BOM/EOL).",
    promptSnippet: "Write a file (encoding-safe)",
    promptGuidelines: undefined,
    parameters: writeParams as unknown as typeof writeDef.parameters,
    prepareArguments: normalizeWriteArgs as unknown as typeof writeDef.prepareArguments,
    async execute(...args: Parameters<typeof writeDef.execute>) {
      const normalized = normalizeWriteArgs(args[1]);
      const baseCwd = args[4]?.cwd || cwd;
      const call = baseCwd === cwd ? writeDef : createWriteToolDefinition(baseCwd, { operations: writeOps });
      const callArgs = (normalized !== undefined ? [args[0], normalized, args[2], args[3], args[4]] : args) as Parameters<typeof writeDef.execute>;
      return call.execute(...callArgs);
    },
  });
  pi.registerTool(createCharsetEditDefinition(cwd, scope));
  pi.registerTool(createApplyPatchDefinition(cwd, scope));

  pi.registerTool(createEncodingGrepDefinition(cwd));

  let notePromise: Promise<string | null> | null = null;
  const noteOnce = () => {
    if (!notePromise) notePromise = systemNoteFor(cwd);
    return notePromise;
  };

  const resetAllCaches = () => {
    clearConfigCache();
    clearEncodingNotes();
    clearReadBaselines(scope);
    clearClassifyCache();
    _resetOsEncodingCache();
    notePromise = null;
  };

  const statusHandler = async (_args: string, ctx: any) => {
    const baseCwd = ctx?.cwd || cwd;
    const found = await findNearestConfig(baseCwd);
    const cfgFile = found ? (found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)) : null;
    const lines = [
      `pi-charset v${PLUGIN_VERSION}（Pi ${VERSION}）`,
      `cwd: ${baseCwd}`,
      cfgFile
        ? `配置: ${cfgFile}`
        : `配置: 零配置自适应模式（未放置 ${CONFIG_FILENAME}，按文件字节与同目录上下文自动读写）`,
      "接管: read（支持 outline、ranges、hashlines）/ write / edit（Search/Replace、Hashline、Patch、Whole File）/ apply_patch / grep（多编码搜索）",
      `命令: /charset-status | /charset-undo [list|b<批次>|#<序号>|<路径>] | /charset-scan [--damaged] | /charset-init [--dry-run] [${PRESET_TEMPLATES.join("|")}]`,
    ];
    const journal = journalEntries();
    if (journal.length) {
      lines.push(`可撤销写入（本会话）: ${journal.length} 条，最近 ${journal.slice(0, 3).map((e) => `${e.batchId !== undefined ? `[B${e.batchId}] ` : ""}#${e.id} ${e.op} ${path.relative(baseCwd, e.absPath) || e.absPath}`).join("；")}`);
    }
    if (found?.warnings?.length) lines.push(`配置警告: ${found.warnings.join("；")}`);
    lines.push("说明: 若其它扩展注册了同名文件工具，以 Pi 的扩展加载顺序为准（后注册者生效）。");
    const text = lines.join("\n");
    ctx.ui?.notify?.(text, "info");
  };

  pi.registerCommand("charset-status", {
    description: "编码扩展状态：插件与 Pi 版本、cwd、生效模式与接管范围",
    handler: statusHandler,
  });

  pi.registerCommand("charset-init", {
    description: `生成 ${CONFIG_FILENAME} 配置脚手架（支持自动扫描或模板 ${PRESET_TEMPLATES.join("/")}）`,
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetInit(ctx?.cwd || cwd, args);
      if (res.wroteFile) resetAllCaches();
      ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");
    },
  });

  pi.registerCommand("charset-undo", {
    description: "撤销本会话最近一次 write/edit 或整批 apply_patch（恢复写入前字节；文件其后有改动则拒绝）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const target = args.trim();
      if (target === "list") {
        const journal = journalEntries();
        const text = journal.length
          ? journal.map((e) => {
              const tag = e.batchId !== undefined ? `[B${e.batchId}]`.padEnd(6) : "      ";
              return `${tag} #${e.id}  ${new Date(e.time).toLocaleTimeString()}  ${e.op.padEnd(6)}  ${path.relative(baseCwd, e.absPath) || e.absPath}  (${e.before ? e.before.length + "B" : "新建"} → ${e.afterBytes !== null ? e.afterBytes + "B" : "删除"})`;
            }).join("\n")
          : "本会话还没有可撤销的写入。";
        ctx.ui?.notify?.(text, "info");
        return;
      }
      if (/^--?h(elp)?$/.test(target)) { ctx.ui?.notify?.(UNDO_USAGE, "info"); return; }
      const result = await undoWrite(target || undefined, baseCwd, scope);
      if (result.ok) {
        const items = result.entries ?? [{ entry: result.entry, action: result.action }];
        if (items.length > 1) {
          const detail = items.map(({ entry: e, action }) =>
            `  #${e.id} ${e.op}: ${action === "removed" ? "已删除新建文件" : `已恢复 ${e.before!.length}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
          ).join("\n");
          ctx.ui?.notify?.(`已整批撤销${result.batchId !== undefined ? ` B${result.batchId}` : ""}（共 ${items.length} 项）：\n${detail}`, "info");
        } else {
          const e = result.entry;
          ctx.ui?.notify?.(`已撤销${result.batchId !== undefined ? ` [B${result.batchId}]` : ""} #${e.id}（${e.op}）：${result.action === "removed" ? "已删除本扩展新建的文件" : `已恢复写入前的 ${e.before!.length} 字节`} ${path.relative(baseCwd, e.absPath) || e.absPath}`, "info");
        }
      } else {
        ctx.ui?.notify?.(`${result.reason}\n${UNDO_USAGE}`, "warning");
      }
    },
  });

  pi.registerCommand("charset-scan", {
    description: "扫描当前工程目录的编码与行尾分布（支持 --damaged 排查历史乱码）",
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetScan(ctx?.cwd || cwd, args);
      ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");
    },
  });

  // Register custom bash/powershell tools only when transcodeBash is explicitly enabled in the nearest config.
  const shellRule = shellRuleFor(cwd);
  if (shellRule) {
    const shell = readPiShellSettings(cwd);
    const localBashOps = createLocalBashOperations(shell.shellPath ? { shellPath: shell.shellPath } : undefined);
    pi.registerTool(
      createBashToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(localBashOps, shellRule) as never,
        ...(shell.shellPath ? { shellPath: shell.shellPath } : {}),
        ...(shell.shellCommandPrefix ? { commandPrefix: shell.shellCommandPrefix } : {}),
      }),
    );
    if (powerShellHost.createPowerShellToolDefinition && powerShellHost.createLocalPowerShellOperations) {
      pi.registerTool(powerShellHost.createPowerShellToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(powerShellHost.createLocalPowerShellOperations(), shellRule) as never,
        ...(shell.shellCommandPrefix ? { commandPrefix: shell.shellCommandPrefix } : {}),
      }));
    }
    for (const w of shellRule.warnings) pushEncodingNote(cwd, w);
  }

  pi.on("session_start", async () => {
    resetAllCaches();
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason === "reload") {
      resetAllCaches();
    }
  });

  pi.on("before_agent_start", async (event) => {
    const note = await noteOnce();
    if (!note) return undefined;
    return { systemPrompt: event.systemPrompt + "\n\n" + note };
  });

  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "bash" && event.toolName !== "powershell") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const command = typeof input.command === "string" ? input.command : "";
    if (!command) return undefined;
    const baseCwd = ctx?.cwd || cwd;
    const verdict = await evaluateShellGuard(command, baseCwd);
    if (verdict.action === "block") {
      ctx?.ui?.notify?.(verdict.reason!, "warning");
      return { block: true, reason: verdict.reason };
    }
    if (verdict.action === "warn" && verdict.reason) {
      ctx?.ui?.notify?.(verdict.reason, "warning");
    }
    return undefined;
  });

  pi.on("tool_result", async (event, ctx) => {
    const name = event.toolName;
    if (name === "bash" || name === "powershell") {
      const sn = drainShellNotes();
      if (sn.length === 0) return undefined;
      for (const n of sn) ctx.ui?.notify?.(n, "info");
      if (event.isError) return undefined;
      const suffix = notesToSuffix(sn);
      const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
      return { content: [...content, { type: "text", text: suffix }] };
    }
    if (name !== "edit" && name !== "write") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const rel = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : null;
    if (!rel) return undefined;
    const baseCwd = ctx?.cwd || cwd;
    let abs: string;
    try {
      abs = resolveEditPath(rel, baseCwd);
    } catch {
      abs = path.isAbsolute(rel) ? rel : path.resolve(baseCwd, rel);
    }
    const notes = drainEncodingNotes(abs);
    if (notes.length === 0) return undefined;
    for (const n of notes) ctx.ui?.notify?.(n, "info");
    if (event.isError) return undefined;
    const suffix = notesToSuffix(notes);
    if (!suffix) return undefined;
    const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
    return { content: [...content, { type: "text", text: suffix }] };
  });
}
