// File I/O operations for Pi's read, write, and edit tools:
// - Read: single-read buffer -> image binary guard -> read plan -> decode to UTF-8 -> record SHA-1 baseline fingerprint.
// - Write: single pre-write disk read -> write plan & Gate 3 -> Gate 1 (unmappable code points) -> line-ending & BOM restoration
//          -> pre-write round-trip check -> SHA-1 baseline conflict check -> atomic replace -> Gate 2 (post-write read-back).
import { readFile, mkdir, access, rename, unlink, open, stat, lstat, realpath } from "node:fs/promises";
import { constants, realpathSync, type Stats } from "node:fs";
import * as path from "node:path";
import { randomBytes, createHash } from "node:crypto";
import type {
  ReadOperations,
  WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { clearConfigCache, configGeneration, CONFIG_FILENAME, invalidateSiblingInference, resolveLocale, type LocaleMode, type ResolvedConfig } from "./config";
import { effectiveRuleFor, resolveReadPlan, resolveWritePlan, type WritePlan } from "./resolve";
import { normalizePathKey } from "./path-key";
import {
  canEncodeAll,
  charListMessage,
  decodeToUtf8,
  encodeFromUtf8,
  escapeUnmappable,
  formatUnmappableDetails,
  isGBEncoding,
  isWellFormed,
  normalizeEncoding,
  unmappableChars,
  unmappableDetails,
} from "./encoding/converter";
import { classifyBuffer, containsNul, describeVerdict, invalidateClassifyCache, type Kind, type Verdict } from "./encoding/classify";
import { sameFileStamp, stampFromStat, type FileStamp } from "./encoding/file-stamp";
import { fastCanEncodeAll, fastDecodeDbcs, hasCombiningSequences, spliceEditedBytes } from "./encoding/fast-codec";
import {
  detectLineEndingKind,
  dominantLineEndingStyle,
  restoreLineEndings,
  type LineEndingKind,
} from "./encoding/line-endings";
import iconv from "iconv-lite";
import { planEdits, type EditReplacement, type PlannedText } from "./edit/plan";
import { EditError } from "./edit/diagnostics";
import { pushEncodingNote } from "./notify";
import { autoCommit, recordWrite } from "./journal";
import {
  detectSupportedImageMimeType,
  detectSupportedImageMimeTypeFromFile,
} from "./encoding/mime";

const BOM_BYTES = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
  utf16be: Buffer.from([0xfe, 0xff]),
} as const;

/**
 * SHA-1 fingerprint recorded when a file is read, checked before writes to detect external edits.
 * Entries hold a normalized path and a 40-character SHA-1; memory grows with files read in the session.
 * Session start and extension reload clear the map. Do not silently evict entries:
 * that would discard external-modification conflict detection for previously read files.
 */
export interface ReadScope {
  readonly baselines: Map<string, string>;
  epoch: number;
}
export const createReadScope = (): ReadScope => ({ baselines: new Map(), epoch: 0 });
const defaultReadScope = createReadScope();

function recordBaseline(scope: ReadScope, key: string, hash: string): void {
  scope.baselines.set(key, hash);
}

/** Canonical identity of a path (parent realpath plus name, case-folded on Windows); shared by the undo journal. */
export async function canonicalKey(absPath: string): Promise<string> {
  return baselineKey(absPath);
}

/** Record the session's observed version for bytes that are known to be on disk (used by undo). */
export async function rememberObserved(absPath: string, bytes: Buffer, scope: ReadScope): Promise<void> {
  recordBaseline(scope, await baselineKey(absPath), sha1(bytes));
}

export function clearReadBaselines(scope = defaultReadScope): void {
  scope.baselines.clear();
  scope.epoch++;
  clearDecodedReadCache();
}

async function canonicalTarget(absPath: string): Promise<string> {
  try {
    return path.join(await realpath(path.dirname(absPath)), path.basename(absPath));
  } catch {
    return path.resolve(absPath);
  }
}
const baselineKey = async (absPath: string) => normalizePathKey(await canonicalTarget(absPath));
const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

export interface ReadFileMeta {
  readonly encoding: string;
  readonly kind: Kind;
  readonly bom: boolean;
  readonly lineEnding: LineEndingKind;
  readonly transcoded: boolean;
}

interface DecodedReadEntry {
  readonly stamp: FileStamp;
  readonly configGen: number;
  readonly raw: Buffer;
  readonly utf8Buf: Buffer;
  readonly rawSha1: string;
  readonly key: string;
  readonly meta: ReadFileMeta;
  readonly verdict: Verdict;
  readonly rule: ResolvedConfig;
  readonly warnings: readonly string[];
  readonly note: string | null;
  readonly memBytes: number;
}

// Bounded 16 MiB unified file-content cache validated by nanosecond FileStamp + configGeneration().
// Eliminates redundant disk reads, classification, DBCS decoding, and SHA-1 hashing across read -> read and read -> edit.
const MAX_READ_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_READ_CACHE_BYTES = 4 * 1024 * 1024;
const decodedReadCache = new Map<string, DecodedReadEntry>();
let decodedReadCacheBytes = 0;

export function clearDecodedReadCache(): void {
  decodedReadCache.clear();
  decodedReadCacheBytes = 0;
}

export function decodedReadCacheStats(): { entries: number; bytes: number } {
  return { entries: decodedReadCache.size, bytes: decodedReadCacheBytes };
}

function invalidateDecodedReadCache(absPath: string): void {
  const keys = new Set<string>([normalizePathKey(path.resolve(absPath))]);
  try {
    const dirReal = realpathSync.native(path.dirname(absPath));
    keys.add(normalizePathKey(path.join(dirReal, path.basename(absPath))));
  } catch { /* parent may not exist */ }
  for (const [k, entry] of decodedReadCache) {
    if (keys.has(k) || keys.has(entry.key)) {
      decodedReadCacheBytes -= entry.memBytes;
      decodedReadCache.delete(k);
    }
  }
}

function stashDecodedRead(cacheKey: string, entry: DecodedReadEntry): void {
  const size = entry.memBytes;
  if (size > MAX_SINGLE_READ_CACHE_BYTES) return;
  const prev = decodedReadCache.get(cacheKey);
  if (prev) {
    decodedReadCacheBytes -= prev.memBytes;
    decodedReadCache.delete(cacheKey);
  }
  while (decodedReadCacheBytes + size > MAX_READ_CACHE_BYTES && decodedReadCache.size > 0) {
    const oldestKey = decodedReadCache.keys().next().value!;
    decodedReadCacheBytes -= decodedReadCache.get(oldestKey)!.memBytes;
    decodedReadCache.delete(oldestKey);
  }
  decodedReadCache.set(cacheKey, entry);
  decodedReadCacheBytes += size;
}

function isFreshCacheHit(entry: DecodedReadEntry | undefined, curStamp: FileStamp | null, curGen: number): entry is DecodedReadEntry {
  return (
    entry !== undefined &&
    curStamp !== null &&
    entry.configGen === curGen &&
    sameFileStamp(entry.stamp, curStamp) &&
    (curStamp.size >= 64 * 1024 || Date.now() - curStamp.mtimeMs >= 50)
  );
}

function mixedLineEndingError(absPath: string, locale?: LocaleMode, suggested?: "CRLF" | "LF"): Error {
  const rec = (suggested ?? "lf").toLowerCase();
  if (resolveLocale(locale) === "en") {
    return new Error(
      `[MIXED_EOL; not_applied] Refused to write ${absPath}: file contains mixed CRLF and LF line endings. ` +
        `Run /charset fix ${absPath} (or /charset-normalize-eol ${absPath} --to ${rec}) before editing.`,
    );
  }
  return new Error(
    `[MIXED_EOL; not_applied] 拒写 ${absPath}：文件同时包含 CRLF 与 LF（混合换行）。` +
      `直接写入会将全文行尾统一，已拒绝修改；文件仍可正常读取。` +
      `请先执行 /charset fix（或 /charset-normalize-eol ${absPath} --to ${rec}）一键统一为多数行尾后再修改。`,
  );
}

async function readAsUtf8Buffer(
  absPath: string,
  opts?: {
    observe?: (key: string, hash: string) => void;
    notify?: (note: string) => void;
    onMeta?: (meta: ReadFileMeta) => void;
  },
): Promise<Buffer> {
  const cacheKey = normalizePathKey(path.resolve(absPath));
  const curGen = configGeneration();
  let curStamp: FileStamp | null = null;
  try {
    const st = await stat(absPath, { bigint: true });
    if (st.isFile()) curStamp = stampFromStat(st);
  } catch {
    curStamp = null;
  }

  const cached = curStamp ? decodedReadCache.get(cacheKey) : undefined;
  if (isFreshCacheHit(cached, curStamp, curGen)) {
    const notify = opts?.notify ?? ((note: string) => pushEncodingNote(absPath, note));
    for (const warning of cached.warnings) notify(warning);
    if (cached.note) notify(cached.note);
    if (opts?.observe) opts.observe(cached.key, cached.rawSha1);
    opts?.onMeta?.(cached.meta);
    return cached.utf8Buf;
  }

  const raw = await readFile(absPath);
  if (detectSupportedImageMimeType(raw)) return raw;

  const plan = await resolveReadPlan(absPath, raw);
  const notify = opts?.notify ?? ((note: string) => pushEncodingNote(absPath, note));
  for (const warning of plan.warnings) notify(warning);
  if (plan.note) notify(plan.note);
  if (plan.verdict.kind === "binary") return raw;

  const key = await baselineKey(absPath);
  const rawSha1 = sha1(raw);
  if (opts?.observe) opts.observe(key, rawSha1);
  const utf8Buf =
    plan.encoding === "UTF-8" || plan.encoding === "BINARY" || plan.encoding === "UNKNOWN"
      ? raw
      : Buffer.from(decodeToUtf8(raw, plan.encoding), "utf-8");
  const meta: ReadFileMeta = {
    encoding: plan.encoding,
    kind: plan.verdict.kind,
    bom: plan.verdict.bom,
    lineEnding: detectLineEndingKind(raw, plan.verdict.encoding),
    transcoded: plan.transcoded,
  };
  opts?.onMeta?.(meta);
  if (curStamp && curStamp.size === raw.length && (!plan.rule.adaptive || plan.verdict.kind !== "ascii")) {
    const memBytes = raw === utf8Buf ? raw.length : raw.length + utf8Buf.length;
    stashDecodedRead(cacheKey, {
      stamp: curStamp,
      configGen: configGeneration(),
      raw,
      utf8Buf,
      rawSha1,
      key,
      meta,
      verdict: plan.verdict,
      rule: plan.rule,
      warnings: plan.warnings,
      note: plan.note,
      memBytes,
    });
  }
  return utf8Buf;
}

function isNotFound(e: unknown): boolean {
  return (e as { code?: string })?.code === "ENOENT";
}

/** Replacing a hard-linked path with a fresh inode would silently leave the other names on stale content. */
function hardLinkError(absPath: string, nlink: number, locale?: LocaleMode): Error {
  if (resolveLocale(locale) === "en") {
    return new Error(
      `[HARDLINK_REFUSED; not_applied] Refused to write ${absPath}: file has ${nlink} hard links; atomic replacement would detach sibling links.`,
    );
  }
  return new Error(
    `[HARDLINK_REFUSED; not_applied] 拒写 ${absPath}：该文件有 ${nlink} 个硬链接。替换会断开与其他路径名的关联，已拒绝写入。请直接修改原文件或先解除硬链接。`,
  );
}

const symlinkError = (absPath: string, locale?: LocaleMode) =>
  resolveLocale(locale) === "en"
    ? new Error(`[SYMLINK_REFUSED; not_applied] Refused to write ${absPath}: path is a symbolic link. Edit the link target directly.`)
    : new Error(`[SYMLINK_REFUSED; not_applied] 拒写 ${absPath}：该路径为符号链接（symlink）。为防止替换符号链接本身或引发安全竞态，已拒绝写入。请直接对目标文件进行修改。`);

/** Read the target file once prior to writing (returns null if the file does not exist yet). Rejects symlinks. */
async function readExistingOrNull(absPath: string): Promise<Buffer | null> {
  try {
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) throw symlinkError(absPath);
    if (lst.isFile() && lst.nlink > 1) throw hardLinkError(absPath, lst.nlink);
    if (!lst.isFile()) return null;
    return await readFile(absPath);
  } catch (e) {
    if (isNotFound(e)) return null;
    throw e;
  }
}

function gate1Message(
  absPath: string,
  text: string,
  bad: string[],
  enc: string,
  strategy: string,
  locale?: LocaleMode,
): string {
  const details = unmappableDetails(text, enc, 12);
  const list = details.length > 0 ? formatUnmappableDetails(details) : charListMessage(bad.slice(0, 12));
  const more = bad.length > 12 ? (resolveLocale(locale) === "en" ? `... (${bad.length} distinct chars)` : `…共 ${bad.length} 个不同字符`) : "";
  const isGb = isGBEncoding(enc);
  const isGb18030 = normalizeEncoding(enc) === "GB18030";

  if (resolveLocale(locale) === "en") {
    const suggestion = isGb && !isGb18030
      ? `Replace unsupported chars, or set "writeEncoding" to "GB18030" or "UTF-8".`
      : `Replace unsupported chars, or set "writeEncoding" to "UTF-8".`;
    return `[GATE1_UNMAPPABLE; not_applied] Refused to write ${absPath}: ${enc} cannot represent ${list}${more}. ${suggestion} (unmappable="${strategy}")`;
  }

  let suggestion: string;
  if (isGb && !isGb18030) {
    suggestion = `建议替换上述字符，或将该目录/pattern 的 "writeEncoding" 改为 "GB18030"（GBK 超集，原 GBK 字节保持不变）或 "UTF-8"。`;
  } else if (isGb18030) {
    suggestion = `建议替换上述字符，或将 "writeEncoding" 改为 "UTF-8"。`;
  } else {
    suggestion = `建议替换上述字符，或将 "writeEncoding" 改为可覆盖上述码点的编码（如 UTF-8 或 GB18030）。`;
  }

  const stratOptions =
    isGb && !isGb18030
      ? `（当前 unmappable="${strategy}"；也可设为 "escape" 转为 \\uXXXX，或设为 "drop-to-gb18030" 自动升为 GB18030）`
      : `（当前 unmappable="${strategy}"；也可设为 "escape" 转为 \\uXXXX）`;

  return (
    `[GATE1_UNMAPPABLE; not_applied] 闸门 1 拒写 ${absPath}：目标编码 ${enc} 无法表示以下内容（写出将变为 '?'）：` +
    `${list}${more}。${suggestion}${stratOptions}`
  );
}

function applyGate1(
  plan: WritePlan,
  text: string,
  absPath: string,
): { encoding: string; text: string; note: string | null } {
  const enc = plan.encoding!;
  const strategy = plan.rule?.unmappable ?? "error";
  const locale = plan.rule?.locale;
  if (canEncodeAll(text, enc)) return { encoding: enc, text, note: null };
  const bad = unmappableChars(text, enc);
  if (bad.length === 0) return { encoding: enc, text, note: null };
  if (strategy === "escape") {
    const escaped = escapeUnmappable(text, enc);
    return {
      encoding: enc,
      text: escaped,
      note:
        `闸门 1（escape）：${bad.length} 个 ${enc} 无法表示的字符已转为 \\uXXXX 转义：` +
        `${charListMessage(bad.slice(0, 12))}`,
    };
  }
  if (strategy === "drop-to-gb18030" && isGBEncoding(enc) && normalizeEncoding(enc) !== "GB18030") {
    if (unmappableChars(text, "GB18030").length === 0) {
      return {
        encoding: "GB18030",
        text,
        note:
          `闸门 1（drop-to-gb18030）：${enc} 无法表示 ${charListMessage(bad.slice(0, 12))}，` +
          `本次已升为 GB18030 写出`,
      };
    }
    throw new Error(gate1Message(absPath, text, unmappableChars(text, "GB18030"), "GB18030", strategy, locale));
  }
  throw new Error(gate1Message(absPath, text, bad, enc, strategy, locale));
}

function encodeForWrite(
  plan: WritePlan,
  encoding: string,
  text: string,
  absPath: string,
  prevRaw: Buffer | null,
): { bytes: Buffer; text: string; bomLen: number; provenLossless: boolean } {
  // Strip any leading U+FEFF from the text body and restore BOM at the byte level via plan.addBom.
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  // Unified line ending handling across all encodings
  const kind: LineEndingKind | null =
    prevRaw === null ? null : detectLineEndingKind(prevRaw, plan.verdict?.encoding ?? encoding);
  if (kind === "MIXED") {
    const suggested = dominantLineEndingStyle(prevRaw!, plan.verdict?.encoding ?? encoding);
    throw mixedLineEndingError(absPath, plan.rule?.locale, suggested);
  }
  let restored = body;
  if (kind === "CRLF" || kind === "LF") {
    restored = restoreLineEndings(body, kind);
  } else if (kind === null && plan.rule?.newFileLineEnding) {
    restored = restoreLineEndings(body, plan.rule.newFileLineEnding);
  }

  const upper = encoding.toUpperCase();
  if (!isWellFormed(restored)) {
    throw new Error(
      resolveLocale(plan.rule?.locale) === "en"
        ? `[INVALID_UNICODE; not_applied] Refused to write ${absPath}: content contains lone UTF-16 surrogates.`
        : upper === "UTF-8"
          ? `[INVALID_UNICODE; not_applied] 拒写 ${absPath}：内容含孤立 UTF-16 代理项，UTF-8 编码会产生 U+FFFD，已拒绝落盘。`
          : `[INVALID_UNICODE; not_applied] 拒写 ${absPath}：内容含孤立 UTF-16 代理项，已拒绝落盘。`,
    );
  }
  if (upper === "UTF-8") {
    const bom = plan.addBom === "utf8" ? BOM_BYTES.utf8 : Buffer.alloc(0);
    const bodyBytes = Buffer.from(restored, "utf-8");
    return { bytes: bom.length ? Buffer.concat([bom, bodyBytes]) : bodyBytes, text: restored, bomLen: bom.length, provenLossless: true };
  }

  const bytes = encodeFromUtf8(restored, encoding);
  const bom =
    plan.addBom === "utf16le" ? BOM_BYTES.utf16le : plan.addBom === "utf16be" ? BOM_BYTES.utf16be : Buffer.alloc(0);
  const out = bom.length ? Buffer.concat([bom, bytes]) : bytes;
  // When fastCanEncodeAll already proved every scalar value round-trips cleanly without combining sequences,
  // decoding the full output buffer again is redundant.
  const fastOk = fastCanEncodeAll(restored, encoding) === true;
  if (!fastOk && decodeToUtf8(out.subarray(bom.length), encoding) !== restored) {
    throw new Error(
      `拒写 ${absPath}：内容经 ${encoding} 编码后解码不一致，已拒绝落盘。可将 writeEncoding 改为 UTF-8 或 GB18030。`,
    );
  }
  return { bytes: out, text: restored, bomLen: bom.length, provenLossless: true };
}

/** Verify written bytes, encoding classification, and decoded text on disk; keep on-disk state if verification fails. */
export async function verifyWritten(
  absPath: string,
  expectedBytes: Buffer,
  expectedText: string,
  encoding: string,
  rule: ResolvedConfig,
  bomLen = 0,
  provenLossless = false,
): Promise<string | null> {
  let written: Buffer;
  try {
    written = await readFile(absPath);
  } catch (e) {
    return `写后无法回读（${(e as Error).message}）`;
  }
  if (Buffer.compare(written, expectedBytes) !== 0) {
    return `写后回读的字节与预期不一致（${written.length}B vs ${expectedBytes.length}B，可能被其它进程改写）`;
  }
  const v = classifyBuffer(written, {
    sourceEncoding: encoding,
    autoCandidates: rule.autoCandidates,
    force: false,
  });
  const encU = encoding.toUpperCase();
  const okKind =
    v.kind === "ascii" ||
    (encU === "UTF-8" && (v.kind === "utf8" || v.kind === "utf8-bom")) ||
    (encU !== "UTF-8" && (v.kind === "cjk" || v.kind === "config")) ||
    (encU === "UTF-16LE" && v.kind === "utf16le") ||
    (encU === "UTF-16BE" && v.kind === "utf16be");
  if (!okKind) return `写后判定为 ${describeVerdict(v)}，与期望 ${encoding} 不符`;
  if (encU !== "UTF-8" && v.kind === "cjk" && normalizeEncoding(v.encoding) !== normalizeEncoding(encoding)) {
    return `写后判定为 ${v.encoding}，与期望 ${encoding} 不符`;
  }
  // written is already byte-identical to expectedBytes, which was proven lossless before writing.
  // Only re-decode if the caller did not already prove lossless round-trip on expectedText.
  if (!provenLossless && fastCanEncodeAll(expectedText, encoding) !== true) {
    const text =
      encU === "UTF-8"
        ? written.subarray(bomLen).toString("utf-8")
        : decodeToUtf8(written.subarray(bomLen), encoding);
    if (text !== expectedText) {
      const i = firstDiffIndex(text, expectedText);
      return `写后按 ${encoding} 解码与期望文本不一致（首个差异偏移 ${i}）`;
    }
  }
  return null;
}

function firstDiffIndex(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export interface WriteSeam {
  writeBytes: (absPath: string, bytes: Buffer, expectedPrevRaw?: Buffer | null) => Promise<void>;
}

export const defaultWriteSeam: WriteSeam = { writeBytes: atomicReplace };

async function writeEncoded(absPath: string, utf8content: string, seam: WriteSeam = defaultWriteSeam, scope = defaultReadScope): Promise<void> {
  const epoch = scope.epoch;
  await withPathLock(absPath, () => writeEncodedLocked(absPath, utf8content, seam, scope, epoch));
}

async function writeEncodedLocked(
  absPath: string,
  utf8content: string,
  seam: WriteSeam,
  scope: ReadScope,
  epoch: number,
): Promise<void> {
  // Single pre-write disk read shared across plan resolution, line-ending detection, and SHA-1 baseline check.
  const prevRaw = await readExistingOrNull(absPath);
  const plan = await resolveWritePlan(absPath, utf8content, prevRaw);
  const locale = plan.rule?.locale;
  if (plan.reject) throw new Error(`[GATE3_REJECTED; not_applied] ${plan.reject}`);
  for (const w of plan.warnings) pushEncodingNote(absPath, w);

  const g1 = applyGate1(plan, utf8content, absPath);
  if (g1.note) pushEncodingNote(absPath, g1.note);
  const { bytes, text, bomLen, provenLossless } = encodeForWrite(plan, g1.encoding, g1.text, absPath, prevRaw);

  const key = await baselineKey(absPath);
  const remembered = scope.baselines.get(key);
  if (remembered !== undefined) {
    if (prevRaw === null) {
      throw new Error(
        resolveLocale(locale) === "en"
          ? `[STALE_READ; not_applied] Refused to write ${absPath}: file was deleted externally after the last read.`
          : `[STALE_READ; not_applied] 拒写 ${absPath}：文件自上次读取后已被外部删除。请重新确认后再操作。`,
      );
    }
    if (sha1(prevRaw) !== remembered) {
      throw new Error(
        resolveLocale(locale) === "en"
          ? `[STALE_READ; not_applied] Refused to write ${absPath}: file was modified externally since the last read. Re-read before writing.`
          : `[STALE_READ; not_applied] 拒写 ${absPath}：文件自上次读取后已被外部修改（磁盘内容与读取基线不一致）。请重新读取该文件后再修改。`,
      );
    }
  }

  const verify = plan.rule?.verifyWrite !== false;
  const existed = prevRaw !== null;
  try {
    await seam.writeBytes(absPath, bytes, prevRaw);
  } catch (e) {
    throw new Error(
      resolveLocale(locale) === "en"
        ? `[WRITE_FAILED; unknown] Failed writing ${absPath}: ${(e as Error).message}. Disk state is unverified; re-read before retrying.`
        : `[WRITE_FAILED; unknown] 写入 ${absPath} 失败：${(e as Error).message}。磁盘当前状态未验证，请重新读取确认后再重试。` +
          `${g1.note ? `（${g1.note}）` : ""}`,
    );
  }
  await recordWrite(absPath, prevRaw, bytes, "write");
  await autoCommit(absPath, plan.rule, "write", (note) => pushEncodingNote(absPath, note));
  if (verify && plan.rule) {
    const problem = await verifyWritten(absPath, bytes, text, g1.encoding, plan.rule, bomLen, provenLossless);
    if (problem) {
      throw new Error(
        resolveLocale(locale) === "en"
          ? `[GATE2_VERIFY_FAILED; unknown] Post-write verification failed for ${absPath}: ${problem}. On-disk state was preserved without rollback; re-read before retrying.`
          : `[GATE2_VERIFY_FAILED; unknown] 闸门 2（写后自校验）失败：${problem}。` +
            (existed
              ? `磁盘内容与本次写入不一致（可能被其它进程改写，外部修改冲突），已保留磁盘现状（未回滚）；请重新读取后决定。`
              : `文件写前不存在，已保留写出的内容供检查（未删除）；请读取核对后决定。`) +
            `${g1.note ? `（${g1.note}）` : ""}`,
      );
    }
  }
  afterWrite(absPath, bytes, scope, key, epoch);
}

export async function prepareNewFileWrite(absPath: string, utf8content: string) {
  const prevRaw = await readExistingOrNull(absPath);
  if (prevRaw !== null) {
    throw new EditError("INVALID_INPUT", `Target file already exists: ${absPath}`);
  }
  const plan = await resolveWritePlan(absPath, utf8content, null);
  if (plan.reject) throw new EditError("UNENCODABLE", plan.reject);
  const g1 = applyGate1(plan, utf8content, absPath);
  const encoded = encodeForWrite(plan, g1.encoding, g1.text, absPath, null);
  return { plan, g1, ...encoded };
}

/** Invalidate every path-scoped cache (classify, decoded-read, sibling inference, and config if .pi-charset.json changed). */
export function invalidatePathCaches(absPath: string): void {
  invalidateClassifyCache(absPath);
  invalidateDecodedReadCache(absPath);
  invalidateSiblingInference(path.dirname(absPath));
  if (path.basename(absPath) === CONFIG_FILENAME) {
    clearConfigCache();
  }
}

/** Pre-fill the unified content cache after a verified write/edit so chained edits and subsequent reads hit warm in ~0.03ms. */
async function warmCacheAfterWrite(
  absPath: string,
  key: string,
  raw: Buffer,
  text: string,
  encoding: string,
  bomLen: number,
  rule: ResolvedConfig,
  verdict: Verdict,
): Promise<void> {
  if (raw.length > MAX_SINGLE_READ_CACHE_BYTES || rule.adaptive) return;
  try {
    const st = await stat(absPath, { bigint: true });
    if (!st.isFile() || Number(st.size) !== raw.length) return;
    const utf8Buf = encoding.toUpperCase() === "UTF-8" ? raw : Buffer.from(text, "utf8");
    const memBytes = raw === utf8Buf ? raw.length : raw.length + utf8Buf.length;
    stashDecodedRead(key, {
      stamp: stampFromStat(st),
      configGen: configGeneration(),
      raw,
      utf8Buf,
      rawSha1: sha1(raw),
      key,
      meta: {
        encoding,
        kind: verdict.kind,
        bom: bomLen > 0,
        lineEnding: detectLineEndingKind(raw, encoding),
        transcoded: encoding.toUpperCase() !== "UTF-8",
      },
      verdict,
      rule,
      warnings: [],
      note: null,
      memBytes,
    });
  } catch { /* Non-fatal: cache simply stays cold on stat error. */ }
}

export function afterWrite(absPath: string, written: Buffer | null, scope: ReadScope, key: string, epoch: number): void {
  invalidatePathCaches(absPath);
  if (scope.epoch === epoch) {
    if (written === null) scope.baselines.delete(key);
    else recordBaseline(scope, key, sha1(written));
  }
}

export function makeReadOperations(
  observe: (key: string, hash: string) => void = (key, hash) => recordBaseline(defaultReadScope, key, hash),
  notify?: (note: string) => void,
  onMeta?: (meta: ReadFileMeta) => void,
): ReadOperations {
  return {
    readFile: (absPath) => readAsUtf8Buffer(absPath, { observe, notify, onMeta }),
    access: (absPath) => access(absPath, constants.R_OK),
    detectImageMimeType: detectSupportedImageMimeTypeFromFile,
  };
}

export function makeWriteOperations(seam: WriteSeam = defaultWriteSeam, scope = defaultReadScope): WriteOperations {
  return {
    writeFile: (absPath, content) => writeEncoded(absPath, content, seam, scope),
    mkdir: (dir) => mkdir(dir, { recursive: true }).then(() => undefined),
  };
}

const RENAME_RETRY_MS = [0, 8, 16, 32, 64, 128];

function isTransientLockError(e: unknown): boolean {
  const code = (e as { code?: string })?.code ?? "";
  return code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "ENOTEMPTY" || code === "EDELET";
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
function temporaryWriteFailure(error: unknown, isEdit: boolean): unknown {
  return isEdit
    ? new EditError("TEMP_WRITE_FAILED", `Could not prepare the temporary file. Target was not replaced: ${String(error)}`)
    : error;
}

/**
 * Atomic file replacement via same-directory temp file + fsync + rename with Windows transient-lock retries.
 * Rejects symbolic links explicitly to prevent replacing symlink targets or race vulnerabilities.
 * Preserves existing POSIX file permissions/mode.
 *
 * TOCTOU note:
 * When expectedPrevRaw is provided, destination state is re-checked immediately before rename.
 * Standard OS filesystem rename cannot perform cross-process atomic CAS without specialized platform
 * locks; this re-check minimizes the TOCTOU race window but cannot guarantee absolute elimination.
 */
export async function atomicReplace(
  absPath: string,
  bytes: Buffer,
  expectedPrevRaw?: Buffer | null,
  beforeRename?: () => Promise<void>,
  signal?: AbortSignal,
  renameFile = rename,
  openTemp = open,
): Promise<void> {
  let existingMode: number | undefined;
  try {
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) throw symlinkError(absPath);
    // The write path reports this before the replacement; the check stays here for any other caller.
    if (lst.isFile() && lst.nlink > 1) throw hardLinkError(absPath, lst.nlink);
    if (lst.isFile()) {
      // POSIX rename checks directory permissions, not the destination's write
      // bit. Respect the existing file's access policy before replacing it.
      await access(absPath, constants.W_OK);
      existingMode = lst.mode;
    }
  } catch (e) {
    if (!isNotFound(e)) throw e;
  }

  const tmp = `${absPath}.${randomBytes(6).toString("hex")}.pi-charset.tmp`;
  const openMode = existingMode !== undefined ? existingMode & 0o777 : undefined;
  // Exclusive creation avoids following an unexpected existing temporary path.
  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await openTemp(tmp, "wx", openMode);
  } catch (error) {
    throw temporaryWriteFailure(error, !!beforeRename);
  }
  try {
    try {
      try {
        await fh.writeFile(bytes);
        if (existingMode !== undefined) await fh.chmod(existingMode & 0o7777);
        await fh.sync();
      } finally {
        await fh.close();
      }
    } catch (error) {
      throw temporaryWriteFailure(error, !!beforeRename);
    }

    for (let i = 0; ; i++) {
      // Recheck on every attempt, including after a Windows lock retry. This is
      // conflict detection, not a cross-process compare-and-swap guarantee.
      await beforeRename?.();
      if (expectedPrevRaw !== undefined) {
        const current = await readExistingOrNull(absPath);
        const mismatch = expectedPrevRaw === null
          ? current !== null
          : current === null || !current.equals(expectedPrevRaw);
        if (mismatch) {
          const message = `拒写 ${absPath}：落盘前复核发现文件已被外部进程修改或删除。请重新读取确认后再操作。`;
          throw beforeRename ? new EditError("STALE_PLAN", message) : new Error(message);
        }
      }
      checkEditAbort(signal);
      try {
        await renameFile(tmp, absPath);
        return;
      } catch (e) {
        if (i >= RENAME_RETRY_MS.length - 1 || !isTransientLockError(e)) throw e;
        // Keep the already-written temporary file rather than rewriting it.
        await sleep(RENAME_RETRY_MS[i + 1]);
      }
    }
  } finally {
    // Covers write/chmod/fsync/close failures as well as recheck/rename failures.
    await unlink(tmp).catch(() => undefined);
  }
}

const pathLocks = new Map<string, Promise<void>>();

/** Serialize async operations targeting the same file path (case-folded on Windows, case-sensitive on POSIX). */
export async function withPathLock<T>(absPath: string, fn: () => Promise<T>): Promise<T> {
  const k = await baselineKey(absPath);
  const tail = pathLocks.get(k) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  const guard = run.then(
    () => undefined,
    () => undefined,
  );
  pathLocks.set(k, guard);
  try {
    return await run;
  } finally {
    if (pathLocks.get(k) === guard) pathLocks.delete(k);
  }
}

type FileIdentity = { readonly dev: number; readonly ino: number };
const sameIdentity = (a: FileIdentity, b: FileIdentity) => a.dev === b.dev && a.ino === b.ino;

export interface FileSnapshot {
  readonly absPath: string;
  readonly key: string;
  readonly raw: Buffer;
  readonly text: string;
  readonly encoding: string;
  readonly bomLength: number;
  readonly version: string;
  readonly generation: number;
  readonly rule: ResolvedConfig;
  readonly identity: FileIdentity;
  readonly verdict: Verdict;
}

function assertEditableFile(st: Stats, absPath: string): void {
  if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || (st.mode & 0o222) === 0) {
    throw new EditError("UNSUPPORTED_FILE", `Expected a regular writable file with no symbolic or hard links: ${absPath}`);
  }
}

function encodeExact(text: string, encoding: string): Buffer {
  return encoding === "UTF-8" ? Buffer.from(text, "utf8") : encodeFromUtf8(text, encoding);
}

function decodeExact(bytes: Buffer, encoding: string): string {
  if (encoding === "UTF-8") return bytes.toString("utf8");
  const fast = fastDecodeDbcs(bytes, encoding);
  if (fast !== null) return fast;
  return iconv.decode(bytes, encoding, { stripBOM: false });
}

export async function loadSnapshot(absPath: string, scope: ReadScope): Promise<FileSnapshot> {
  const resolved = await canonicalTarget(absPath);
  const key = normalizePathKey(resolved);
  let raw: Buffer;
  let identity: FileIdentity;
  let cachedHit: DecodedReadEntry | undefined;
  try {
    const initial = await lstat(resolved, { bigint: true });
    assertEditableFile(
      {
        isFile: () => initial.isFile(),
        isSymbolicLink: () => initial.isSymbolicLink(),
        nlink: Number(initial.nlink),
        mode: Number(initial.mode),
      } as Stats,
      absPath,
    );
    await access(resolved, constants.R_OK | constants.W_OK);
    const curStamp = stampFromStat(initial);
    const curGen = configGeneration();
    const candidate = decodedReadCache.get(key) ?? decodedReadCache.get(normalizePathKey(path.resolve(absPath)));
    if (
      isFreshCacheHit(candidate, curStamp, curGen) &&
      candidate.verdict.kind !== "binary" &&
      candidate.verdict.kind !== "unknown" &&
      !detectSupportedImageMimeType(candidate.raw)
    ) {
      cachedHit = candidate;
      raw = candidate.raw;
      identity = { dev: curStamp.dev, ino: curStamp.ino };
    } else {
      const fh = await open(resolved, "r");
      try {
        const before = await fh.stat();
        if (Number(initial.dev) !== before.dev || Number(initial.ino) !== before.ino) {
          throw new EditError("STALE_PLAN", "File identity changed during snapshot.");
        }
        raw = await fh.readFile();
        const after = await fh.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
          throw new EditError("STALE_PLAN", "File changed during snapshot.");
        }
        identity = { dev: after.dev, ino: after.ino };
      } finally {
        await fh.close();
      }
    }
  } catch (error) {
    if (error instanceof EditError) throw error;
    if (isNotFound(error) && scope.baselines.has(key)) {
      throw new EditError("STALE_READ", `Previously read file is missing: ${absPath}. Re-read it before editing.`);
    }
    throw new EditError(isNotFound(error) ? "NOT_FOUND" : "UNSUPPORTED_FILE", `Cannot open ${absPath}: ${String(error)}`);
  }
  const version = cachedHit ? cachedHit.rawSha1 : sha1(raw);
  const observed = scope.baselines.get(key);
  if (observed !== undefined && observed !== version) {
    throw new EditError("STALE_READ", `File changed after the last read: ${absPath}. Re-read it before editing.`);
  }
  let plan: { encoding: string; verdict: Verdict; rule: ResolvedConfig; note: string | null };
  if (cachedHit) {
    // Re-resolve rule against canonical `resolved` (in-memory cache hit) so Windows 8.3 short names
    // never cause configDir mismatches during commitPlanLocked's sameResolvedRule check.
    const canonicalRule = await effectiveRuleFor(resolved, raw, false);
    if (canonicalRule.force === cachedHit.rule.force && canonicalRule.sourceEncoding === cachedHit.rule.sourceEncoding) {
      plan = { encoding: cachedHit.meta.encoding, verdict: cachedHit.verdict, rule: canonicalRule, note: cachedHit.note };
    } else {
      cachedHit = undefined;
      plan = await resolveReadPlan(resolved, raw, true);
    }
  } else {
    plan = await resolveReadPlan(resolved, raw, true);
  }
  // Capture the config generation corresponding to the resolved plan so commitPlanLocked
  // detects any subsequent config reload or external .pi-charset.json change.
  const generation = configGeneration();
  if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown" || detectSupportedImageMimeType(raw)) {
    throw new EditError("UNSUPPORTED_FILE", plan.note ?? `File encoding is not known text: ${absPath}`);
  }
  // ASCII is compatible with several encodings; choose the scope's write policy only when the existing bytes agree.
  const encoding = plan.verdict.kind === "ascii"
    ? normalizeEncoding(plan.rule.writeEncoding || plan.rule.sourceEncoding) : plan.verdict.encoding;
  const candidateBom =
    encoding === "UTF-8" ? BOM_BYTES.utf8 :
    encoding === "UTF-16LE" ? BOM_BYTES.utf16le :
    encoding === "UTF-16BE" ? BOM_BYTES.utf16be : undefined;
  const bomLength = candidateBom && raw.subarray(0, candidateBom.length).equals(candidateBom) ? candidateBom.length : 0;
  const body = bomLength ? raw.subarray(bomLength) : raw;
  const text = cachedHit && cachedHit.meta.encoding === encoding && cachedHit.rule.readStrategy !== "config"
    ? (bomLength > 0 && cachedHit.utf8Buf.length >= 3 && cachedHit.utf8Buf[0] === 0xef && cachedHit.utf8Buf[1] === 0xbb && cachedHit.utf8Buf[2] === 0xbf
        ? cachedHit.utf8Buf.toString("utf8", 3)
        : cachedHit.utf8Buf.toString("utf8"))
    : decodeExact(body, encoding);
  // Skip redundant full-file re-encoding when the classifier already proved exact round-trip for these bytes.
  const provenByClassifier =
    !plan.verdict.hasFffd &&
    (plan.verdict.kind === "utf8" ||
      plan.verdict.kind === "utf8-bom" ||
      plan.verdict.kind === "utf16le" ||
      plan.verdict.kind === "utf16be" ||
      (plan.verdict.kind === "cjk" && plan.verdict.encoding === encoding));
  if (!provenByClassifier && (!isWellFormed(text) || plan.verdict.hasFffd || !encodeExact(text, encoding).equals(body))) {
    throw new EditError("UNSUPPORTED_FILE", `Original bytes do not round-trip as ${encoding}: ${absPath}`);
  }
  if (plan.encoding !== encoding && !(plan.verdict.kind === "ascii" && text === raw.toString("utf8"))) {
    throw new EditError("UNSUPPORTED_FILE", `Read encoding ${plan.encoding} conflicts with source encoding ${encoding}: ${absPath}`);
  }
  return { absPath: resolved, key, raw, text, encoding, bomLength, version, generation, rule: plan.rule, verdict: plan.verdict, identity };
}

/** Acquire path locks in deterministic lexicographical canonical-key order to prevent deadlocks. */
export async function withPathLocks<T>(absPaths: readonly string[], fn: () => Promise<T>): Promise<T> {
  const keyed = await Promise.all(absPaths.map(async (p) => ({ p, k: await baselineKey(p) })));
  keyed.sort((a, b) => a.k.localeCompare(b.k));
  const unique: string[] = [];
  for (const item of keyed) {
    if (unique.length === 0 || unique[unique.length - 1] !== item.k) unique.push(item.k);
  }
  const acquire = (idx: number): Promise<T> => {
    if (idx >= unique.length) return fn();
    const k = unique[idx];
    const tail = pathLocks.get(k) ?? Promise.resolve();
    const run = tail.then(() => acquire(idx + 1), () => acquire(idx + 1));
    const guard = run.then(() => undefined, () => undefined);
    pathLocks.set(k, guard);
    return run.finally(() => {
      if (pathLocks.get(k) === guard) pathLocks.delete(k);
    });
  };
  return acquire(0);
}

export async function prepareEditWithPlan(
  absPath: string,
  planner: (before: string) => PlannedText,
  scope: ReadScope,
) {
  const snapshot = await loadSnapshot(absPath, scope);
  return prepareEditOutput(snapshot, planner(snapshot.text));
}

export async function prepareEdit(absPath: string, edits: readonly EditReplacement[], scope: ReadScope) {
  return prepareEditWithPlan(absPath, (before) => planEdits(before, edits), scope);
}

const unencodableEditError = (sample: string, encoding: string) => {
  const details = unmappableDetails(sample, encoding, 12);
  const formatted = details.length > 0 ? formatUnmappableDetails(details) : charListMessage(unmappableChars(sample, encoding).slice(0, 12));
  return new EditError("UNENCODABLE", `Not lossless in ${encoding}: ${formatted}`);
};

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameResolvedRule(a: ResolvedConfig, b: ResolvedConfig): boolean {
  return (
    a.configDir === b.configDir &&
    a.sourceEncoding === b.sourceEncoding &&
    a.writeEncoding === b.writeEncoding &&
    a.writeIntent === b.writeIntent &&
    a.readStrategy === b.readStrategy &&
    a.unmappable === b.unmappable &&
    a.verifyWrite === b.verifyWrite &&
    a.protectUtf8 === b.protectUtf8 &&
    a.force === b.force &&
    a.newFileLineEnding === b.newFileLineEnding &&
    a.matchedPattern === b.matchedPattern &&
    a.autoCommit === b.autoCommit &&
    a.hashlines === b.hashlines &&
    a.adaptive === b.adaptive &&
    sameStringArray(a.autoCandidates, b.autoCandidates) &&
    sameStringArray(a.warnings, b.warnings)
  );
}

export function prepareEditOutput(snapshot: FileSnapshot, plan: PlannedText) {
  if (plan.before !== snapshot.text) throw new EditError("STALE_PLAN", "The text plan was built from a different snapshot.");
  if (!plan.changed) return { snapshot, plan, bytes: snapshot.raw };
  // ASCII replacements are identical in every encoding family, so they stay safe on undecidable bytes;
  // anything else could be encoded in the wrong codec and mix encodings inside the file.
  if (snapshot.rule.adaptive && snapshot.verdict.crossFamilyAmbiguous && plan.ranges.some((r) => /[^\x00-\x7f]/.test(r.text))) {
    throw new EditError("AMBIGUOUS_ENCODING",
      `Ambiguous bytes (${snapshot.verdict.candidates.join(", ")}); non-ASCII edits could mix encodings. Declare "encoding" in ${CONFIG_FILENAME} or keep ASCII.`);
  }
  // snapshot.text was already proven lossless in snapshot.encoding at loadSnapshot; for non-combining codecs,
  // checking only the changed range texts is mathematically equivalent to checking all of plan.after (O(changed)).
  const combining = hasCombiningSequences(snapshot.encoding);
  let fastEnc: boolean | null;
  if (!combining) {
    fastEnc = true;
    for (const r of plan.ranges) {
      const check = fastCanEncodeAll(r.text, snapshot.encoding);
      if (check === false) { fastEnc = false; break; }
      if (check === null) { fastEnc = null; break; }
    }
  } else {
    fastEnc = fastCanEncodeAll(plan.after, snapshot.encoding);
  }
  if (fastEnc === false) {
    throw unencodableEditError(plan.after, snapshot.encoding);
  }
  // When every scalar value is proven encodable without combining sequences, splice untouched regions
  // directly from snapshot.raw via C++ memcpy and encode only the changed ranges.
  let bytes: Buffer | null = null;
  if (fastEnc === true && snapshot.raw.length > 16 * 1024) {
    bytes = spliceEditedBytes(snapshot.raw, snapshot.bomLength, plan.before, plan.ranges, snapshot.encoding, encodeExact);
  }
  let body: Buffer;
  if (bytes) {
    body = snapshot.bomLength ? bytes.subarray(snapshot.bomLength) : bytes;
  } else {
    body = encodeExact(plan.after, snapshot.encoding);
    if (fastEnc !== true && decodeExact(body, snapshot.encoding) !== plan.after) {
      throw unencodableEditError(plan.after, snapshot.encoding);
    }
    bytes = snapshot.bomLength ? Buffer.concat([snapshot.raw.subarray(0, snapshot.bomLength), body]) : body;
  }
  if (snapshot.encoding === "UTF-8" && snapshot.bomLength === 0 && body.subarray(0, 3).equals(BOM_BYTES.utf8)) {
    throw new EditError("UNENCODABLE", "A leading U+FEFF would introduce a BOM into a file without one.");
  }
  // The classifier probes BOM-less files for NUL and tests the UTF-32LE marker before UTF-16LE.
  if ((snapshot.bomLength === 0 && containsNul(body)) ||
      (snapshot.encoding === "UTF-16LE" && snapshot.bomLength > 0 && plan.after.startsWith("\u0000"))) {
    throw new EditError("UNENCODABLE", "Replacement would make the edited file classify as binary.");
  }
  // Some legacy codecs combine adjacent code points. Reject edits crossing an encoding boundary.
  if (combining) {
    const original: Buffer[] = [];
    const edited: Buffer[] = [];
    let end = 0;
    for (const edit of plan.ranges) {
      const untouched = encodeExact(plan.before.slice(end, edit.start), snapshot.encoding);
      original.push(untouched, encodeExact(plan.before.slice(edit.start, edit.end), snapshot.encoding));
      edited.push(untouched, encodeExact(edit.text, snapshot.encoding));
      end = edit.end;
    }
    const tail = encodeExact(plan.before.slice(end), snapshot.encoding);
    original.push(tail);
    edited.push(tail);
    if (!Buffer.concat(original).equals(snapshot.raw.subarray(snapshot.bomLength)) || !Buffer.concat(edited).equals(body)) {
      throw new EditError("UNENCODABLE", "Replacement crosses an encoding boundary and could change bytes outside the edit.");
    }
  }
  return { snapshot, plan, bytes };
}

export type PreparedEdit = Awaited<ReturnType<typeof prepareEdit>>;

export function checkEditAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new EditError("CANCELLED", "Operation cancelled before replacement.");
}

export async function commitPlanLocked(
  prepared: PreparedEdit, scope: ReadScope, epoch: number, signal?: AbortSignal,
  replace = atomicReplace, skipAutoCommit = false, batchId?: number,
): Promise<void> {
  checkEditAbort(signal);
  if (scope.epoch !== epoch) throw new EditError("STALE_PLAN", "Session changed during edit.");
  const { snapshot: s, plan, bytes } = prepared;
  const abs = s.absPath;
  const checkEpochAndConfig = () => {
    if (scope.epoch !== epoch || s.generation !== configGeneration()) {
      throw new EditError("STALE_PLAN", "Session or encoding configuration changed during edit.");
    }
  };
  const guard = async () => {
    checkEditAbort(signal);
    checkEpochAndConfig();
    const [current, currentRule] = await Promise.all([lstat(abs).catch(() => null), effectiveRuleFor(abs, s.raw, true)]);
    if (!current || !sameIdentity(s.identity, current)) throw new EditError("STALE_PLAN", "Target file identity changed.");
    assertEditableFile(current, abs);
    if (!sameResolvedRule(currentRule, s.rule)) {
      throw new EditError("STALE_PLAN", "Encoding configuration changed during edit.");
    }
    checkEpochAndConfig();
    const observed = scope.baselines.get(s.key);
    if (observed !== undefined && observed !== s.version) throw new EditError("STALE_READ", "Observed source version changed.");
    checkEditAbort(signal);
  };
  if (!plan.changed) {
    await guard();
    const current = await readFile(abs).catch(() => null);
    if (!current?.equals(s.raw)) throw new EditError("STALE_PLAN", "File changed while checking the no-op.");
    checkEditAbort(signal);
    return;
  }
  try {
    await replace(abs, bytes, s.raw, guard, signal);
  } catch (error) {
    if (error instanceof EditError) throw error;
    throw new EditError("COMMIT_UNKNOWN", `Replacement did not report success. Re-read before retrying: ${String(error)}`, "unknown");
  }
  const written = await readFile(abs).catch(() => null);
  if (!written?.equals(bytes)) {
    throw new EditError("VERIFY_FAILED", "Replacement already ran, but read-back differs or failed. Disk was not rolled back; re-read.", "unknown");
  }
  await recordWrite(abs, s.raw, bytes, "edit", batchId);
  if (!skipAutoCommit) {
    await autoCommit(abs, s.rule, "edit", (note) => pushEncodingNote(abs, note));
  }
  afterWrite(abs, bytes, scope, s.key, epoch);
  if (bytes.length >= 64 * 1024 && s.verdict.kind !== "ascii") {
    await warmCacheAfterWrite(abs, s.key, bytes, plan.after, s.encoding, s.bomLength, s.rule, s.verdict);
  }
}
