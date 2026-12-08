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
  type ReadFileMeta,
  type WriteOutcome,
} from "./operations";
import { createEncodingGrepDefinition } from "./grep";
import { createCharsetEditDefinition, resolveEditPath, resolveReadPathCompat } from "./edit/tool";
import { createApplyPatchDefinition } from "./edit/apply-patch";
import { formatHashlines } from "./edit/hashline";
import { buildFileOutline, extractSymbolView, formatLineRanges, type LineRange } from "./read-view";
import { NativeCharsetClient } from "./native-client";
import { normalizePathKey } from "./path-key";
import { clearConfigCache, findNearestConfig, resolveLocale, shellRuleFor, CONFIG_FILENAME } from "./config";
import { clearClassifyCache, containsNul } from "./encoding/classify";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { readPiShellSettings } from "./pi-settings";
import { makeTranscodingShellOperations, _resetOsEncodingCache } from "./shell";
import { evaluateShellGuard } from "./shell-guard";
import { systemNoteFor } from "./sysnote";
import { clearEncodingNotes, drainEncodingNotes, drainShellNotes, pushEncodingNote, notesToSuffix } from "./notify";
import { runCharsetInit, runCharsetScan, tokenizeCommandArgs, PRESET_TEMPLATES } from "./scaffold";
import {
  autoFixMixedLineEndings,
  convertFileEncoding,
  explainFileEncoding,
  normalizeFileLineEndings,
  runQuickCharsetCheck,
} from "./maintenance";
import { journalEntries, undoWrite, UNDO_USAGE } from "./journal";
import { PLUGIN_VERSION } from "./version";

// Pi 0.84 has the Bash API but does not export a separate PowerShell tool.
const powerShellHost = piHost as typeof piHost & {
  createPowerShellToolDefinition?: typeof createBashToolDefinition;
  createLocalPowerShellOperations?: typeof createLocalBashOperations;
};

type AnyText = { type: "text"; text: string };
type AnyContentPart = AnyText | { type: "image"; data: string; mimeType: string };

/** Mirror Pi's native `toReadOutput` / `readOutputSchema` (`string | { type: "image", data, mimeType, note }`). */
function toReadStructuredContent(
  content: readonly AnyContentPart[],
): string | { type: "image"; data: string; mimeType: string; note: string } {
  const texts: string[] = [];
  let image: { data: string; mimeType: string } | undefined;
  for (const part of content) {
    if (part.type === "text") texts.push(part.text);
    else if (part.type === "image" && !image) image = { data: part.data, mimeType: part.mimeType };
  }
  const joined = texts.join("\n");
  return image ? { type: "image", data: image.data, mimeType: image.mimeType, note: joined } : joined;
}

function aliasFilePath(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object") return raw as undefined;
  const copy = { ...(raw as Record<string, unknown>) };
  if ("file_path" in copy && copy.path === undefined) copy.path = copy.file_path;
  return copy;
}

function normalizeReadArgs(raw: unknown): Record<string, unknown> | undefined {
  const copy = aliasFilePath(raw);
  if (copy && typeof copy.ranges === "string") {
    try {
      const parsed = JSON.parse(copy.ranges);
      if (Array.isArray(parsed)) copy.ranges = parsed;
    } catch { /* Preserve invalid string so normalizeLineRanges reports a clear error. */ }
  }
  return copy;
}

function formatCharsetBadge(meta: ReadFileMeta | undefined): string | undefined {
  if (!meta || (meta.encoding === "UTF-8" && !meta.bom && (meta.lineEnding === "LF" || meta.lineEnding === "NONE"))) return undefined;
  const enc = meta.encoding + (meta.bom ? " BOM" : "");
  return meta.lineEnding === "NONE" ? enc : `${enc} · ${meta.lineEnding}`;
}

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();

  const scope = createReadScope();
  const nativeClient = new NativeCharsetClient(cwd);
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
    symbol: Type.Optional(Type.String({ description: "Extract exact symbol/function range + #if guards" })),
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
      let fileMeta: ReadFileMeta | undefined;
      const notes: string[] = [];
      const readOps = makeReadOperations(
        (key, version) => { observed = { key, version }; },
        (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
        (meta) => { fileMeta = meta; },
      );
      const rawInput = normalizeReadArgs(args[1]) as {
        path?: string;
        offset?: number;
        limit?: number;
        ranges?: LineRange[];
        outline?: boolean;
        symbol?: string;
        hashlines?: boolean;
      } | undefined;
      const baseCwd = args[4]?.cwd || cwd;
      const absPath = typeof rawInput?.path === "string" ? await resolveReadPathCompat(rawInput.path, baseCwd) : null;
      const cfgHashlines = rawInput?.hashlines !== undefined
        ? rawInput.hashlines
        : (await findNearestConfig(absPath ? path.dirname(absPath) : baseCwd))?.config.hashlines === true;

      const symbol = typeof rawInput?.symbol === "string" ? rawInput.symbol.trim() : "";
      // Specialized text views use the native core when available. Pi still owns image and plain-read formatting.
      if (absPath && (symbol || rawInput?.outline === true || rawInput?.ranges !== undefined)) {
        if (args[2]?.aborted) throw new Error("Operation aborted");
        const nativeRes = await nativeClient.callTool(
          "charset_read",
          {
            cwd: baseCwd,
            path: absPath,
            hashlines: cfgHashlines,
            ...(symbol ? { symbol } : rawInput?.outline === true
              ? { outline: true, offset: rawInput.offset, limit: rawInput.limit }
              : { ranges: rawInput?.ranges }),
          },
          args[2],
        );
        if (nativeRes?.isError && !["BINARY_FILE", "UNKNOWN_ENCODING"].includes(String(nativeRes.structuredContent?.code))) {
          throw new Error(nativeRes.text || "Native charset_read view failed");
        }
        if (nativeRes && !nativeRes.isError) {
          const ver = typeof nativeRes.structuredContent?.version === "string" ? nativeRes.structuredContent.version : null;
          const canonicalPath = typeof nativeRes.structuredContent?.path === "string" ? nativeRes.structuredContent.path : absPath;
          if (!args[2]?.aborted && scope.epoch === epoch && ver) {
            scope.baselines.set(normalizePathKey(canonicalPath), ver);
          }
          const content = [{ type: "text" as const, text: nativeRes.text }];
          const enc = typeof nativeRes.structuredContent?.encoding === "string" ? nativeRes.structuredContent.encoding : undefined;
          const eol = typeof nativeRes.structuredContent?.eol === "string" ? nativeRes.structuredContent.eol : undefined;
          const bom = nativeRes.structuredContent?.bom === true;
          const bytesOnDisk = typeof nativeRes.structuredContent?.bytesOnDisk === "number" ? nativeRes.structuredContent.bytesOnDisk : 0;
          const meta: ReadFileMeta | undefined = enc && eol
            ? {
                encoding: enc,
                lineEnding: eol as ReadFileMeta["lineEnding"],
                bom,
                kind: enc === "UTF-8" ? (bom ? "utf8-bom" : "utf8") : enc === "UTF-16BE" ? "utf16be" : enc === "UTF-16LE" ? "utf16le" : "cjk",
                transcoded: enc !== "UTF-8",
                bytesOnDisk,
              }
            : undefined;
          const badge = formatCharsetBadge(meta);
          const charsetDetail = badge && meta ? { charset: { encoding: meta.encoding, lineEnding: meta.lineEnding, bom: meta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

      if (absPath && symbol) {
        const buf = await readOps.readFile(absPath);
        if (args[2]?.aborted) throw new Error("Operation aborted");
        if (!detectSupportedImageMimeType(buf) && !containsNul(buf)) {
          if (!args[2]?.aborted && scope.epoch === epoch && observed) {
            scope.baselines.set(observed.key, observed.version);
          }
          const decoded = buf.toString("utf-8");
          const badge = formatCharsetBadge(fileMeta);
          const view = extractSymbolView(decoded, absPath, symbol, {
            hashlines: cfgHashlines,
            encodingLabel: badge,
          });
          const suffix = notesToSuffix(notes);
          const text = suffix ? view.text + suffix : view.text;
          const content = [{ type: "text" as const, text }];
          const charsetDetail = badge && fileMeta ? { charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
            structuredContent: toReadStructuredContent(content),
          };
        }
      }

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
          const badge = formatCharsetBadge(fileMeta);
          const view = rawInput.outline === true
            ? buildFileOutline(decoded, absPath, {
                offset: rawInput.offset,
                limit: rawInput.limit,
                encodingLabel: badge,
              })
            : formatLineRanges(decoded, rawInput.ranges!, cfgHashlines);
          const suffix = notesToSuffix(notes);
          const text = suffix ? view.text + suffix : view.text;
          const content = [{ type: "text" as const, text }];
          const charsetDetail = badge && fileMeta ? { charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } } : undefined;
          return {
            content,
            details: charsetDetail as typeof read.execute extends (...a: any[]) => Promise<infer R> ? R extends { details?: infer D } ? D : undefined : undefined,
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
      const mixedNote = fileMeta?.lineEnding === "MIXED"
        ? "\n[EOL: MIXED (CRLF+LF) — edits/writes refused until normalized via /charset-normalize-eol]"
        : "";
      const finalSuffix = suffix + mixedNote;
      const finalContent = finalSuffix ? [...content, { type: "text" as const, text: finalSuffix }] : content;
      const badge = formatCharsetBadge(fileMeta);
      const details = badge && fileMeta
        ? { ...(result.details ?? {}), charset: { encoding: fileMeta.encoding, lineEnding: fileMeta.lineEnding, bom: fileMeta.bom, badge } }
        : result.details;
      return {
        ...result,
        content: finalContent,
        details: details as typeof result.details,
        structuredContent: toReadStructuredContent(finalContent as AnyContentPart[]),
      };
    },
    renderResult(result, options, theme, context) {
      const comp = read.renderResult ? read.renderResult(result, options, theme, context) : undefined;
      const badge = (result.details as { charset?: { badge?: string } } | undefined)?.charset?.badge;
      const textComp = comp as unknown as { text?: string; setText?: (t: string) => void } | undefined;
      if (badge && textComp && typeof textComp.setText === "function" && typeof textComp.text === "string") {
        if (!textComp.text.includes(`[${badge}]`)) {
          textComp.setText(`${theme.fg("dim", `[${badge}]`)}${textComp.text}`);
        }
      }
      return comp!;
    },
  });
  const writeDef = createWriteToolDefinition(cwd, { operations: makeWriteOperations(undefined, scope) });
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
    prepareArguments: aliasFilePath as unknown as typeof writeDef.prepareArguments,
    async execute(...args: Parameters<typeof writeDef.execute>) {
      const normalized = aliasFilePath(args[1]);
      const baseCwd = args[4]?.cwd || cwd;
      const signal = args[2];
      const epoch = scope.epoch;
      let outcome: WriteOutcome | undefined;
      const invocationOps = makeWriteOperations(undefined, scope, {
        signal,
        epoch,
        onOutcome: (o) => { outcome = o; },
      });
      const call = createWriteToolDefinition(baseCwd, { operations: invocationOps });
      const callArgs = (normalized !== undefined ? [args[0], normalized, args[2], args[3], args[4]] : args) as Parameters<typeof writeDef.execute>;
      const result = await call.execute(...callArgs);
      if (!outcome) return result;
      const details = { ...(result.details && typeof result.details === "object" ? result.details : {}), charset: outcome };
      if (!outcome.applied && !outcome.changed) {
        const displayPath = typeof normalized?.path === "string" ? normalized.path : "";
        const text = `No changes made to ${displayPath || "file"} (${outcome.bytesOnDisk}B, ${outcome.encoding}, ${outcome.eol}).`;
        return {
          ...result,
          content: [{ type: "text" as const, text }],
          details: details as unknown as typeof result.details,
        };
      }
      return {
        ...result,
        details: details as unknown as typeof result.details,
      };
    },
  });
  pi.registerTool(createCharsetEditDefinition(cwd, scope));
  pi.registerTool(createApplyPatchDefinition(cwd, scope));

  pi.registerTool(createEncodingGrepDefinition(cwd, nativeClient));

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

  const shellRule = shellRuleFor(cwd);
  const registeredShellTools = !!shellRule;
  let warnedBashMojibake = false;

  const statusHandler = async (_args: string, ctx: any) => {
    const baseCwd = ctx?.cwd || cwd;
    const found = await findNearestConfig(baseCwd);
    const isEn = resolveLocale(found?.config.locale) === "en";
    const cfgFile = found ? (found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)) : null;
    const st = nativeClient.status();
    const engineSummaryEn = st.engine === "rust-native"
      ? `rust-native (grep and read symbol/outline/ranges via persistent child; plain read/write/edit/patch via ts; ${st.reason})`
      : `node (${st.reason})`;
    const engineSummaryZh = st.engine === "rust-native"
      ? `rust-native（grep、read 的 symbol/outline/ranges 走常驻原生子进程；普通 read、write/edit/patch 走 ts；${st.reason}）`
      : `node（${st.reason}）`;
    const lines = isEn
      ? [
          `pi-charset v${PLUGIN_VERSION} (Pi ${VERSION})`,
          `Engine: ${engineSummaryEn}`,
          `cwd: ${baseCwd}`,
          cfgFile
            ? `Config: ${cfgFile}`
            : `Config: zero-config adaptive mode (no ${CONFIG_FILENAME}; deterministic byte classification + sibling inference)`,
          "Tools: read (outline, symbol, ranges, hashlines) / write / edit (edits, hashlines, patch, wholeFile) / apply_patch / grep (multi-encoding)",
          "Commands: /charset-status | /charset-explain <path> | /charset-normalize-eol <path> --to crlf|lf | /charset-convert <path> --to <enc> | /charset-undo | /charset-scan | /charset-init",
        ]
      : [
          `pi-charset v${PLUGIN_VERSION}（Pi ${VERSION}）`,
          `核心引擎: ${engineSummaryZh}`,
          `cwd: ${baseCwd}`,
          cfgFile
            ? `配置: ${cfgFile}`
            : `配置: 零配置自适应模式（未放置 ${CONFIG_FILENAME}，按文件字节与同目录上下文自动读写）`,
          "接管: read（支持 outline、symbol、ranges、hashlines）/ write / edit（Search/Replace、Hashline、Patch、Whole File）/ apply_patch / grep（多编码搜索）",
          `命令: /charset-status | /charset-explain <路径> | /charset-normalize-eol <路径> --to crlf|lf | /charset-convert <路径> --to <编码> | /charset-undo | /charset-scan | /charset-init`,
        ];
    if (found?.config.transcodeBash && !registeredShellTools) {
      lines.push(
        isEn
          ? "Note: transcodeBash is enabled in config, but shell transcoding tools were not registered at startup. Run /reload to activate."
          : "提示: 配置已开启 transcodeBash，当前会话尚未注册转码 Shell 工具，请执行 /reload 使其生效。",
      );
    }
    const journal = journalEntries();
    if (journal.length) {
      const recent = journal.slice(0, 3).map((e) => `${e.batchId !== undefined ? `[B${e.batchId}] ` : ""}#${e.id} ${e.op} ${path.relative(baseCwd, e.absPath) || e.absPath}`).join(isEn ? "; " : "；");
      lines.push(isEn ? `Undoable writes (session): ${journal.length}, latest ${recent}` : `可撤销写入（本会话）: ${journal.length} 条，最近 ${recent}`);
    }
    if (found?.warnings?.length) lines.push(isEn ? `Config warnings: ${found.warnings.join("; ")}` : `配置警告: ${found.warnings.join("；")}`);
    lines.push(
      isEn
        ? "Note: if another extension registers the same file tools, Pi's extension load order applies (last registered wins)."
        : "说明: 若其它扩展注册了同名文件工具，以 Pi 的扩展加载顺序为准（后注册者生效）。",
    );
    ctx.ui?.notify?.(lines.join("\n"), "info");
  };

  const notifyResult = (ctx: any, res: { ok: boolean; text: string }) =>
    ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");

  const runSafe = async (ctx: any, fn: () => Promise<{ ok: boolean; text: string }>) => {
    try { notifyResult(ctx, await fn()); } catch (e) { ctx.ui?.notify?.(e instanceof Error ? e.message : String(e), "warning"); }
  };

  pi.registerCommand("charset", {
    description: "零门槛一键体检与修复（无参数体检 | fix [路径] 一键修混合换行 | setup 生成配置）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      const sub = (toks[0] ?? "").toLowerCase();
      if (!sub) return notifyResult(ctx, await runQuickCharsetCheck(baseCwd));
      if (sub === "fix") {
        const dryRun = toks.includes("--dry-run");
        const targetArg = toks.slice(1).find((t) => !t.startsWith("-"));
        return runSafe(ctx, () => autoFixMixedLineEndings(baseCwd, targetArg ? resolveEditPath(targetArg, baseCwd) : null, scope, dryRun));
      }
      if (sub === "setup" || sub === "init") {
        const res = await runCharsetInit(baseCwd, toks.slice(1).join(" "));
        if (res.wroteFile) resetAllCaches();
        return notifyResult(ctx, res);
      }
      if (sub === "status") return statusHandler("", ctx);
      ctx.ui?.notify?.("用法: /charset [fix [路径] [--dry-run] | setup | status]", "info");
    },
  });

  pi.registerCommand("charset-status", {
    description: "编码扩展状态：插件与 Pi 版本、cwd、生效模式与接管范围",
    handler: statusHandler,
  });

  pi.registerCommand("charset-init", {
    description: `生成 ${CONFIG_FILENAME} 配置脚手架（支持自动扫描或模板 ${PRESET_TEMPLATES.join("/")}）`,
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetInit(ctx?.cwd || cwd, args);
      if (res.wroteFile) resetAllCaches();
      notifyResult(ctx, res);
    },
  });

  pi.registerCommand("charset-undo", {
    description: "撤销本会话最近一次 write/edit 或整批 apply_patch（恢复写入前字节；文件其后有改动则拒绝）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const isEn = resolveLocale((await findNearestConfig(baseCwd))?.config.locale) === "en";
      const target = args.trim();
      if (target === "list") {
        const journal = journalEntries();
        const text = journal.length
          ? journal.map((e) => {
              const tag = e.batchId !== undefined ? `[B${e.batchId}]`.padEnd(6) : "      ";
              const beforeLabel = e.before ? `${e.before.length}B` : isEn ? "new" : "新建";
              const afterLabel = e.afterBytes !== null ? `${e.afterBytes}B` : isEn ? "deleted" : "删除";
              return `${tag} #${e.id}  ${new Date(e.time).toLocaleTimeString()}  ${e.op.padEnd(6)}  ${path.relative(baseCwd, e.absPath) || e.absPath}  (${beforeLabel} → ${afterLabel})`;
            }).join("\n")
          : isEn ? "No undoable writes recorded in this session." : "本会话还没有可撤销的写入。";
        ctx.ui?.notify?.(text, "info");
        return;
      }
      if (/^--?h(elp)?$/.test(target)) {
        ctx.ui?.notify?.(
          isEn
            ? "Usage: /charset-undo [list | b<batchId> | #<id> | <path>]\nReverts the latest session write (or whole apply_patch batch); refuses if modified externally."
            : UNDO_USAGE,
          "info",
        );
        return;
      }
      const result = await undoWrite(target || undefined, baseCwd, scope);
      if (result.ok) {
        const items = result.entries ?? [{ entry: result.entry, action: result.action }];
        if (items.length > 1) {
          const detail = items.map(({ entry: e, action }) =>
            isEn
              ? `  #${e.id} ${e.op}: ${action === "removed" ? "removed added file" : `restored ${e.before!.length}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`
              : `  #${e.id} ${e.op}: ${action === "removed" ? "已删除新建文件" : `已恢复 ${e.before!.length}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
          ).join("\n");
          ctx.ui?.notify?.(
            isEn
              ? `Reverted batch${result.batchId !== undefined ? ` B${result.batchId}` : ""} (${items.length} items):\n${detail}`
              : `已整批撤销${result.batchId !== undefined ? ` B${result.batchId}` : ""}（共 ${items.length} 项）：\n${detail}`,
            "info",
          );
        } else {
          const e = result.entry;
          ctx.ui?.notify?.(
            isEn
              ? `Undid${result.batchId !== undefined ? ` [B${result.batchId}]` : ""} #${e.id} (${e.op}): ${result.action === "removed" ? "removed created file" : `restored ${e.before!.length}B`} ${path.relative(baseCwd, e.absPath) || e.absPath}`
              : `已撤销${result.batchId !== undefined ? ` [B${result.batchId}]` : ""} #${e.id}（${e.op}）：${result.action === "removed" ? "已删除本扩展新建的文件" : `已恢复写入前的 ${e.before!.length} 字节`} ${path.relative(baseCwd, e.absPath) || e.absPath}`,
            "info",
          );
        }
      } else {
        ctx.ui?.notify?.(
          isEn
            ? `${result.reason}\nUsage: /charset-undo [list | b<batchId> | #<id> | <path>]`
            : `${result.reason}\n${UNDO_USAGE}`,
          "warning",
        );
      }
    },
  });

  pi.registerCommand("charset-scan", {
    description: "扫描当前工程目录的编码与行尾分布（支持 --damaged 排查历史乱码）",
    handler: async (args: string, ctx: any) => notifyResult(ctx, await runCharsetScan(ctx?.cwd || cwd, args)),
  });

  pi.registerCommand("charset-explain", {
    description: "解释指定文件的字节判定、命中规则、读写编码、BOM/EOL 与项目线索",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      if (toks.length !== 1 || /^--?h(elp)?$/i.test(toks[0])) {
        ctx.ui?.notify?.("用法: /charset-explain <文件路径>", "info");
        return;
      }
      notifyResult(ctx, await explainFileEncoding(resolveEditPath(toks[0], baseCwd), baseCwd));
    },
  });

  pi.registerCommand("charset-normalize-eol", {
    description: "安全统一混合换行文件（保持原编码与 BOM，可 /charset-undo）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      let filePath = "", to: "CRLF" | "LF" | null = null, dryRun = false;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === "--dry-run") dryRun = true;
        else if (t === "--to" && i + 1 < toks.length) {
          const v = toks[++i].toUpperCase();
          if (v === "CRLF" || v === "LF") to = v;
        } else if (!t.startsWith("-") && !filePath) filePath = t;
      }
      if (!filePath || !to) return ctx.ui?.notify?.("用法: /charset-normalize-eol <文件路径> --to crlf|lf [--dry-run]", "warning");
      await runSafe(ctx, () => normalizeFileLineEndings(resolveEditPath(filePath, baseCwd), to!, scope, dryRun));
    },
  });

  pi.registerCommand("charset-convert", {
    description: "受控转码（带闸门 1/2 预检与 /charset-undo，无需关闭 shellGuard 或手跑 iconv）",
    handler: async (args: string, ctx: any) => {
      const baseCwd = ctx?.cwd || cwd;
      const toks = tokenizeCommandArgs(args);
      let filePath = "", to = "", bom: boolean | undefined, dryRun = false;
      for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t === "--dry-run") dryRun = true;
        else if (t === "--bom") bom = true;
        else if (t === "--no-bom") bom = false;
        else if (t === "--to" && i + 1 < toks.length) to = toks[++i];
        else if (!t.startsWith("-") && !filePath) filePath = t;
      }
      if (!filePath || !to) {
        return ctx.ui?.notify?.("用法: /charset-convert <文件路径> --to <UTF-8|GB18030|GBK|UTF-16LE|...> [--bom|--no-bom] [--dry-run]", "warning");
      }
      await runSafe(ctx, () => convertFileEncoding(resolveEditPath(filePath, baseCwd), to, scope, { bom, dryRun }));
    },
  });

  // Register custom bash/powershell tools only when transcodeBash is explicitly enabled in the nearest config.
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
    warnedBashMojibake = false;
    resetAllCaches();
  });
  pi.on("session_shutdown", async () => {
    await nativeClient.close();
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason === "reload") {
      warnedBashMojibake = false;
      resetAllCaches();
      await nativeClient.reset();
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
      if (sn.length > 0) {
        for (const n of sn) ctx.ui?.notify?.(n, "info");
        if (event.isError) return undefined;
        const suffix = notesToSuffix(sn);
        const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
        return { content: [...content, { type: "text", text: suffix }] };
      }
      // Once per session, gently alert users when unconfigured bash/powershell output contains U+FFFD mojibake.
      if (!registeredShellTools && !warnedBashMojibake) {
        const parts = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
        if (parts.some((p) => p.type === "text" && p.text.includes("\ufffd"))) {
          warnedBashMojibake = true;
          const isEn = resolveLocale((await findNearestConfig(ctx?.cwd || cwd))?.config.locale) === "en";
          ctx.ui?.notify?.(
            isEn
              ? `[pi-charset] Detected garbled shell output (U+FFFD). Run /charset setup and enable "transcodeBash": true (then /reload) to auto-transcode compiler output.`
              : `[pi-charset] 检测到终端输出含乱码（U+FFFD）。可执行 /charset setup 并在 .pi-charset.json 中设 "transcodeBash": true（然后 /reload）自动转码编译输出。`,
            "info",
          );
        }
      }
      return undefined;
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
