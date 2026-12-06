// Controlled encoding maintenance, rule inspection, and project-hint discovery:
// - /charset-explain <path>: full decision trace (bytes, config/override, adaptive rule, BOM, EOL, project hints).
// - /charset-normalize-eol <path> --to crlf|lf [--dry-run]: atomic, encoding-preserving EOL normalization with /charset-undo.
// - /charset-convert <path> --to <enc> [--bom|--no-bom] [--dry-run]: Gate-1/2 verified transcoding with /charset-undo.
// - detectProjectHints(dir): reads .editorconfig, .gitattributes, pom.xml, CMakeLists.txt for prior encoding/EOL signals.
import { constants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { access, lstat, readFile } from "node:fs/promises";
import * as path from "node:path";
import { findNearestConfig, resolveLocale, CONFIG_FILENAME } from "./config";
import { classifyBuffer, describeVerdict } from "./encoding/classify";
import {
  canEncodeAll,
  decodeToUtf8,
  encodeFromUtf8,
  formatUnmappableDetails,
  isSupportedEncoding,
  normalizeEncoding,
  unmappableDetails,
} from "./encoding/converter";
import { detectLineEndingKind, dominantLineEndingStyle, restoreLineEndings, type LineEndingStyle } from "./encoding/line-endings";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { allocateBatchId, recordWrite } from "./journal";
import {
  afterWrite,
  atomicReplace,
  canonicalKey,
  verifyWritten,
  withPathLock,
  type ReadScope,
} from "./operations";
import { resolveReadPlan, resolveWritePlan } from "./resolve";

const BOM = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
  utf16be: Buffer.from([0xfe, 0xff]),
} as const;

export interface ProjectHint {
  readonly source: string;
  readonly encoding?: string;
  readonly lineEnding?: LineEndingStyle;
  readonly detail: string;
}

/** Inspect .editorconfig, .gitattributes, pom.xml, and CMakeLists.txt in `dir` for declared encoding/EOL conventions. */
export function detectProjectHints(dir: string): ProjectHint[] {
  const hints: ProjectHint[] = [];
  const readSmall = (name: string): string | null => {
    const p = path.join(dir, name);
    if (!existsSync(p)) return null;
    try {
      const buf = readFileSync(p);
      return buf.length <= 256 * 1024 ? buf.toString("utf8") : null;
    } catch {
      return null;
    }
  };

  const ec = readSmall(".editorconfig");
  if (ec) {
    const charsetMatch = /^\s*charset\s*=\s*([^\s#;]+)/im.exec(ec);
    const eolMatch = /^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(ec);
    if (charsetMatch || eolMatch) {
      const rawCharset = charsetMatch?.[1]?.trim();
      let enc: string | undefined;
      if (rawCharset) {
        const clean = rawCharset.toLowerCase() === "utf-8-bom" ? "UTF-8" : rawCharset;
        if (isSupportedEncoding(clean)) enc = normalizeEncoding(clean);
      }
      const lineEnding = eolMatch ? (eolMatch[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".editorconfig",
        ...(enc ? { encoding: enc } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [rawCharset ? `charset=${rawCharset}` : "", lineEnding ? `end_of_line=${lineEnding.toLowerCase()}` : ""]
          .filter(Boolean)
          .join(", "),
      });
    }
  }

  const ga = readSmall(".gitattributes");
  if (ga) {
    const wte = /working-tree-encoding=([^\s#]+)/i.exec(ga);
    const eol = /\beol=(crlf|lf)\b/i.exec(ga);
    if (wte || eol) {
      const enc = wte && isSupportedEncoding(wte[1]) ? normalizeEncoding(wte[1]) : undefined;
      const lineEnding = eol ? (eol[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".gitattributes",
        ...(enc ? { encoding: enc } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [wte ? `working-tree-encoding=${wte[1]}` : "", eol ? `eol=${eol[1].toLowerCase()}` : ""]
          .filter(Boolean)
          .join(", "),
      });
    }
  }

  const pom = readSmall("pom.xml");
  if (pom) {
    const m = /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(pom);
    if (m && isSupportedEncoding(m[1])) {
      hints.push({
        source: "pom.xml",
        encoding: normalizeEncoding(m[1]),
        detail: `project.build.sourceEncoding=${m[1]}`,
      });
    }
  }

  const cmake = readSmall("CMakeLists.txt");
  if (cmake) {
    const m = /(?:\/source-charset:|-finput-charset=)([A-Za-z0-9._-]+)/i.exec(cmake);
    if (m && isSupportedEncoding(m[1])) {
      hints.push({
        source: "CMakeLists.txt",
        encoding: normalizeEncoding(m[1]),
        detail: m[0],
      });
    }
  }

  return hints;
}

export interface MaintenanceResult {
  readonly ok: boolean;
  readonly text: string;
  readonly changed?: boolean;
}

/** Produce a full `git check-ignore -v` style explanation of how pi-charset reads and writes `absPath`. */
export async function explainFileEncoding(absPath: string, cwd: string): Promise<MaintenanceResult> {
  const rel = path.relative(cwd, absPath) || absPath;
  const found = await findNearestConfig(path.dirname(absPath));
  let raw: Buffer | null = null;
  let statDesc = "does not exist yet (new file)";
  try {
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) statDesc = "symbolic link (write refused)";
    else if (!lst.isFile()) statDesc = "not a regular file";
    else {
      raw = await readFile(absPath);
      statDesc = `${raw.length}B${lst.nlink > 1 ? ` (${lst.nlink} hard links — write refused)` : ""}`;
    }
  } catch (e) {
    if ((e as { code?: string })?.code !== "ENOENT") {
      return { ok: false, text: `Cannot inspect ${rel}: ${(e as Error).message}` };
    }
  }

  const readPlan = await resolveReadPlan(absPath, raw, true);
  const writePlan = await resolveWritePlan(absPath, "", raw);
  const eol = raw ? detectLineEndingKind(raw, readPlan.verdict.encoding) : (readPlan.rule.newFileLineEnding ?? "default");
  const hints = detectProjectHints(found?.configDir ?? cwd);

  const lines = [
    `[charset-explain] ${rel} (${statDesc})`,
    `  Config: ${found ? `${found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)}${readPlan.rule.matchedPattern ? ` (override "${readPlan.rule.matchedPattern}")` : " (root rule)"}` : "zero-config adaptive mode"}`,
    `  Byte verdict: ${raw ? describeVerdict(readPlan.verdict) : "N/A (new file)"}`,
    `  Read encoding: ${readPlan.encoding}${readPlan.verdict.bom ? " (with BOM)" : ""}`,
    `  Write target: ${writePlan.encoding ?? "REJECTED"}${writePlan.addBom ? ` (BOM: ${writePlan.addBom})` : ""}`,
    `  Line endings: ${eol}${eol === "MIXED" ? " (writes refused; run /charset-normalize-eol)" : ""}`,
    `  Gates: unmappable=${readPlan.rule.unmappable}, verifyWrite=${readPlan.rule.verifyWrite}, protectUtf8=${readPlan.rule.protectUtf8}, force=${readPlan.rule.force}`,
  ];
  if (readPlan.verdict.candidates.length > 1) {
    lines.push(`  Candidates: ${readPlan.verdict.candidates.join(", ")}${readPlan.verdict.crossFamilyAmbiguous ? " (AMBIGUOUS — declare encoding in .pi-charset.json)" : ""}`);
  }
  if (writePlan.reject) lines.push(`  Write status: REJECTED — ${writePlan.reject}`);
  if (hints.length) {
    lines.push(`  Project hints: ${hints.map((h) => `${h.source}(${h.detail})`).join("; ")}`);
  }
  if (readPlan.warnings.length) {
    lines.push(`  Warnings: ${readPlan.warnings.join("; ")}`);
  }
  return { ok: true, text: lines.join("\n") };
}

async function loadEditableTarget(absPath: string): Promise<{ raw: Buffer; encoding: string; bomLen: number; rule: Awaited<ReturnType<typeof resolveReadPlan>>["rule"]; verdict: Awaited<ReturnType<typeof resolveReadPlan>>["verdict"] }> {
  const lst = await lstat(absPath);
  if (lst.isSymbolicLink()) throw new Error(`[SYMLINK_REFUSED; not_applied] Refused to modify symbolic link: ${absPath}`);
  if (!lst.isFile()) throw new Error(`[UNSUPPORTED_FILE; not_applied] Not a regular file: ${absPath}`);
  if (lst.nlink > 1) throw new Error(`[HARDLINK_REFUSED; not_applied] Refused to modify hard-linked file (${lst.nlink} links): ${absPath}`);
  await access(absPath, constants.R_OK | constants.W_OK);
  const raw = await readFile(absPath);
  if (detectSupportedImageMimeType(raw)) throw new Error(`[UNSUPPORTED_FILE; not_applied] Binary image file cannot be modified: ${absPath}`);
  const plan = await resolveReadPlan(absPath, raw, true);
  if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown") {
    throw new Error(`[GATE3_REJECTED; not_applied] Refused to modify ${plan.verdict.kind.toUpperCase()} file: ${absPath}`);
  }
  const encoding = plan.verdict.kind === "ascii"
    ? normalizeEncoding(plan.rule.writeEncoding || plan.rule.sourceEncoding)
    : plan.verdict.encoding;
  const bomBytes =
    encoding === "UTF-8" ? BOM.utf8 : encoding === "UTF-16LE" ? BOM.utf16le : encoding === "UTF-16BE" ? BOM.utf16be : null;
  const bomLen = bomBytes && raw.subarray(0, bomBytes.length).equals(bomBytes) ? bomBytes.length : 0;
  return { raw, encoding, bomLen, rule: plan.rule, verdict: plan.verdict };
}

/**
 * Safely normalize line endings of `absPath` to CRLF or LF while preserving exact on-disk encoding and BOM.
 * Atomic replacement + Gate 2 verification + /charset-undo journaling (resolves MIXED_EOL without shell bypass).
 */
export async function normalizeFileLineEndings(
  absPath: string,
  style: LineEndingStyle,
  scope: ReadScope,
  dryRun = false,
  batchId?: number,
): Promise<MaintenanceResult> {
  return withPathLock(absPath, async () => {
    const epoch = scope.epoch;
    const { raw, encoding, bomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === style || currentEol === "NONE") {
      return { ok: true, changed: false, text: `No change needed: ${absPath} already uses ${currentEol} (${encoding}).` };
    }
    const bodyRaw = bomLen ? raw.subarray(bomLen) : raw;
    const text = decodeToUtf8(bodyRaw, encoding);
    const normalized = restoreLineEndings(text, style);
    const encodedBody = encoding === "UTF-8" ? Buffer.from(normalized, "utf8") : encodeFromUtf8(normalized, encoding);
    if (decodeToUtf8(encodedBody, encoding) !== normalized) {
      throw new Error(`[GATE1_UNMAPPABLE; not_applied] Round-trip check failed for ${encoding} during EOL normalization.`);
    }
    const out = bomLen ? Buffer.concat([raw.subarray(0, bomLen), encodedBody]) : encodedBody;
    if (dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would normalize ${absPath} EOL: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B).`,
      };
    }
    await atomicReplace(absPath, out, raw);
    await recordWrite(absPath, raw, out, "write", batchId);
    if (rule.verifyWrite !== false) {
      const problem = await verifyWritten(absPath, out, normalized, encoding, rule, bomLen, true);
      if (problem) throw new Error(`[GATE2_VERIFY_FAILED; unknown] Post-write check failed: ${problem}`);
    }
    afterWrite(absPath, out, scope, await canonicalKey(absPath), epoch);
    return {
      ok: true,
      changed: true,
      text: `Normalized ${absPath} line endings: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B; /charset-undo available).`,
    };
  });
}

const HEALTH_SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);
const MAX_HEALTH_FILES = 500;
const MAX_HEALTH_FILE_BYTES = 2 * 1024 * 1024;

function collectWorkspaceFiles(rootDir: string, acc: string[]): void {
  const stack = [rootDir];
  while (stack.length > 0 && acc.length < MAX_HEALTH_FILES) {
    const cur = stack.pop()!;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (acc.length >= MAX_HEALTH_FILES) break;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!HEALTH_SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) stack.push(path.join(cur, e.name));
      } else if (e.isFile() && e.name !== CONFIG_FILENAME) {
        acc.push(path.join(cur, e.name));
      }
    }
  }
}

/** Foolproof one-command workspace health check (`/charset` with no arguments). */
export async function runQuickCharsetCheck(cwd: string): Promise<MaintenanceResult> {
  const found = await findNearestConfig(cwd);
  const isEn = resolveLocale(found?.config.locale) === "en";
  const hints = detectProjectHints(found?.configDir ?? cwd);
  const files: string[] = [];
  collectWorkspaceFiles(cwd, files);

  const encCounts = new Map<string, number>();
  const mixedFiles: string[] = [];
  const unknownFiles: string[] = [];
  let textFiles = 0;

  for (const abs of files) {
    let st: ReturnType<typeof statSync>;
    try { st = statSync(abs); } catch { continue; }
    if (st.size === 0 || st.size > MAX_HEALTH_FILE_BYTES) continue;
    let buf: Buffer;
    try { buf = readFileSync(abs); } catch { continue; }
    if (detectSupportedImageMimeType(buf)) continue;
    const v = classifyBuffer(buf, null, { exhaustive: false });
    if (v.kind === "binary") continue;
    textFiles++;
    const label = v.kind === "ascii" ? "UTF-8/ASCII" : v.encoding;
    encCounts.set(label, (encCounts.get(label) ?? 0) + 1);
    const rel = path.relative(cwd, abs).replace(/\\/g, "/");
    if (v.kind === "unknown") unknownFiles.push(rel);
    else if (detectLineEndingKind(buf, v.encoding) === "MIXED") mixedFiles.push(rel);
  }

  const dist = [...encCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([enc, n]) => `${enc} ${n}`)
    .join(" / ") || (isEn ? "none" : "无");
  const modeStr = found
    ? (isEn ? `config (${path.basename(found.configPath ?? CONFIG_FILENAME)})` : `已配置 (${path.basename(found.configPath ?? CONFIG_FILENAME)})`)
    : (isEn ? "zero-config auto-protection — no setup needed" : "零配置自动保护已开启，无需任何手动配置");

  const healthy = mixedFiles.length === 0 && unknownFiles.length === 0;
  const lines: string[] = [];
  if (isEn) {
    lines.push(`${healthy ? "OK" : "ATTENTION"}: pi-charset (${modeStr})`);
    lines.push(`  Scanned ${textFiles} text file(s): ${dist} | mixed-EOL: ${mixedFiles.length} | damaged/unknown: ${unknownFiles.length}`);
    if (hints.length) lines.push(`  Auto-detected project hints: ${hints.map((h) => `${h.source}(${h.detail})`).join("; ")}`);
    if (mixedFiles.length) lines.push(`  Mixed line endings: ${mixedFiles.slice(0, 5).join(", ")}${mixedFiles.length > 5 ? " ..." : ""} -> run /charset fix`);
    if (unknownFiles.length) lines.push(`  Damaged/unknown: ${unknownFiles.slice(0, 5).join(", ")}${unknownFiles.length > 5 ? " ..." : ""} -> run /charset-scan --damaged`);
    if (healthy) lines.push(`  Everything looks clean. Just edit normally; /charset-undo reverts any write.`);
  } else {
    lines.push(`${healthy ? "正常" : "需处理"}：pi-charset（${modeStr}）`);
    lines.push(`  已体检 ${textFiles} 个文本文件：${dist}｜混合换行：${mixedFiles.length}｜受损/未知：${unknownFiles.length}`);
    if (hints.length) lines.push(`  已自动识别项目线索：${hints.map((h) => `${h.source}(${h.detail})`).join("；")}`);
    if (mixedFiles.length) lines.push(`  混合换行文件：${mixedFiles.slice(0, 5).join(", ")}${mixedFiles.length > 5 ? " ..." : ""} -> 输入 /charset fix 一键修复`);
    if (unknownFiles.length) lines.push(`  受损/未知文件：${unknownFiles.slice(0, 5).join(", ")}${unknownFiles.length > 5 ? " ..." : ""} -> 输入 /charset-scan --damaged 排查`);
    if (healthy) lines.push(`  一切正常，直接读写编辑即可；随时可用 /charset-undo 撤回。`);
  }
  return { ok: healthy, text: lines.join("\n") };
}

/** Foolproof one-command auto-fix (`/charset fix [path]`): normalizes mixed EOLs to each file's majority style under one undo batch. */
export async function autoFixMixedLineEndings(
  cwd: string,
  targetAbs: string | null,
  scope: ReadScope,
  dryRun = false,
): Promise<MaintenanceResult> {
  const isEn = resolveLocale((await findNearestConfig(cwd))?.config.locale) === "en";
  const candidates: string[] = [];
  if (targetAbs) {
    candidates.push(targetAbs);
  } else {
    collectWorkspaceFiles(cwd, candidates);
  }

  const toFix: { abs: string; style: LineEndingStyle }[] = [];
  for (const abs of candidates) {
    let st: ReturnType<typeof statSync>;
    try { st = statSync(abs); } catch { continue; }
    if (!st.isFile() || st.size === 0 || st.size > MAX_HEALTH_FILE_BYTES) continue;
    let buf: Buffer;
    try { buf = readFileSync(abs); } catch { continue; }
    if (detectSupportedImageMimeType(buf)) continue;
    const v = classifyBuffer(buf, null, { exhaustive: false });
    if (v.kind === "binary" || v.kind === "unknown") continue;
    if (detectLineEndingKind(buf, v.encoding) === "MIXED") {
      toFix.push({ abs, style: dominantLineEndingStyle(buf, v.encoding) });
    }
  }

  if (toFix.length === 0) {
    return {
      ok: true,
      changed: false,
      text: isEn ? "No mixed line-ending files found; nothing to fix." : "未发现混合换行文件，一切正常无需修复。",
    };
  }

  const batchId = toFix.length > 1 && !dryRun ? allocateBatchId() : undefined;
  const fixed: string[] = [];
  for (const item of toFix) {
    const res = await normalizeFileLineEndings(item.abs, item.style, scope, dryRun, batchId);
    if (res.changed) fixed.push(`${path.relative(cwd, item.abs).replace(/\\/g, "/")} -> ${item.style}`);
  }
  if (dryRun) {
    return {
      ok: true,
      changed: fixed.length > 0,
      text: isEn
        ? `[dry-run] Would normalize ${fixed.length} file(s):\n  ${fixed.join("\n  ")}`
        : `[dry-run] 将统一 ${fixed.length} 个混合换行文件：\n  ${fixed.join("\n  ")}`,
    };
  }
  return {
    ok: true,
    changed: fixed.length > 0,
    text: isEn
      ? `Fixed ${fixed.length} mixed-EOL file(s) (original encoding & BOM preserved; /charset-undo reverts):\n  ${fixed.join("\n  ")}`
      : `已一键修复 ${fixed.length} 个混合换行文件（原编码与 BOM 不变，可 /charset-undo 撤回）：\n  ${fixed.join("\n  ")}`,
  };
}

/**
 * Controlled encoding conversion with Gate 1 unmappable pre-flight, BOM control, Gate 2 verification,
 * and /charset-undo journaling — removes any need to disable shellGuard or invoke `iconv`.
 */
export async function convertFileEncoding(
  absPath: string,
  targetLabel: string,
  scope: ReadScope,
  opts?: { bom?: boolean; dryRun?: boolean },
): Promise<MaintenanceResult> {
  if (!isSupportedEncoding(targetLabel)) {
    return { ok: false, text: `Unsupported target encoding: "${targetLabel}".` };
  }
  const targetEncoding = normalizeEncoding(targetLabel);
  return withPathLock(absPath, async () => {
    const epoch = scope.epoch;
    const { raw, encoding: srcEncoding, bomLen: srcBomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === "MIXED") {
      throw new Error(
        `[MIXED_EOL; not_applied] Refused to convert ${absPath}: file has mixed CRLF/LF. Run /charset-normalize-eol first.`,
      );
    }
    const bodyRaw = srcBomLen ? raw.subarray(srcBomLen) : raw;
    const text = decodeToUtf8(bodyRaw, srcEncoding);
    if (!canEncodeAll(text, targetEncoding)) {
      const details = unmappableDetails(text, targetEncoding, 12);
      throw new Error(
        `[GATE1_UNMAPPABLE; not_applied] Cannot convert ${absPath} to ${targetEncoding}: unmappable chars ${formatUnmappableDetails(details)}.`,
      );
    }
    const up = targetEncoding.toUpperCase();
    const wantBom =
      opts?.bom !== undefined
        ? opts.bom
        : up === "UTF-16LE" || up === "UTF-16BE"
          ? true
          : up === "UTF-8"
            ? srcBomLen > 0
            : false;
    const targetBom =
      wantBom && up === "UTF-8"
        ? BOM.utf8
        : wantBom && up === "UTF-16LE"
          ? BOM.utf16le
          : wantBom && up === "UTF-16BE"
            ? BOM.utf16be
            : Buffer.alloc(0);
    const encodedBody = up === "UTF-8" ? Buffer.from(text, "utf8") : encodeFromUtf8(text, targetEncoding);
    if (up !== "UTF-8" && decodeToUtf8(encodedBody, targetEncoding) !== text) {
      throw new Error(`[GATE1_UNMAPPABLE; not_applied] Lossless round-trip failed for target encoding ${targetEncoding}.`);
    }
    const out = targetBom.length ? Buffer.concat([targetBom, encodedBody]) : encodedBody;
    if (out.equals(raw)) {
      return { ok: true, changed: false, text: `No change needed: ${absPath} is already ${targetEncoding}${targetBom.length ? " (BOM)" : ""}.` };
    }
    if (opts?.dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would convert ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B).`,
      };
    }
    await atomicReplace(absPath, out, raw);
    await recordWrite(absPath, raw, out, "write");
    if (rule.verifyWrite !== false) {
      const problem = await verifyWritten(absPath, out, text, targetEncoding, rule, targetBom.length, true);
      if (problem) throw new Error(`[GATE2_VERIFY_FAILED; unknown] Post-write check failed: ${problem}`);
    }
    afterWrite(absPath, out, scope, await canonicalKey(absPath), epoch);
    return {
      ok: true,
      changed: true,
      text: `Converted ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B; /charset-undo available).`,
    };
  });
}
