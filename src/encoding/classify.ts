// Deterministic byte-level encoding classifier:
// Order: empty -> BOM (utf8 / utf32->binary / utf16le / utf16be) -> NUL=binary -> force
//        -> pure ASCII (SIMD) -> strict full-buffer UTF-8 (SIMD) -> CJK round-trip candidates -> config fallback -> unknown
import { isAscii, isUtf8 } from "node:buffer";
import { readFileSync, statSync } from "node:fs";
import iconv from "iconv-lite";
import { normalizePathKey } from "../path-key";
import {
  AUTO_CJK_CANDIDATES,
  decodeToUtf8,
  isSingleByteEncoding,
  isStatefulEncoding,
  normalizeEncoding,
} from "./converter";
import { COMMON_HAN, COMMON_HANGUL, JP_KANJI, TOP_HAN } from "./common-scripts";

export type Kind =
  | "utf8"
  | "utf8-bom"
  | "utf16le"
  | "utf16be"
  | "cjk"
  | "binary"
  | "ascii"
  | "unknown"
  | "config";

export interface Verdict {
  kind: Kind;
  encoding: string;
  ambiguous: boolean;
  hasFffd: boolean;
  candidates: string[];
  exhaustive: boolean;
  bom: boolean;
  configReason?: "force" | "undecidable";
  /** Encoding family chosen by the plausibility of the decoded sample when several families round-trip. */
  family?: string | null;
  /** True when the families could not be told apart; non-ASCII writes then need a declared encoding. */
  crossFamilyAmbiguous?: boolean;
}

// Byte-exact round-trips do not separate CJK families: most Big5, Shift_JIS and EUC-KR text also decodes
// and re-encodes losslessly as GBK, as different characters. The decoded sample decides which family is
// real: genuine text is full of common characters, mojibake is not. Kana and Hangul settle Japanese and
// Korean. A thin margin marks the bytes ambiguous instead of guessing.
const FAMILY_REPRESENTATIVES: ReadonlyArray<readonly [string, string]> = [
  ["GB", "GB18030"], ["Big5", "Big5"], ["Shift_JIS", "Shift_JIS"], ["EUC-KR", "EUC-KR"], ["EUC-JP", "EUC-JP"],
];
const FAMILY_OF: Readonly<Record<string, string>> = {
  GB18030: "GB", GBK: "GB", GB2312: "GB", CP936: "GB", "WINDOWS-936": "GB", CSGBK: "GB",
  BIG5: "Big5", "BIG5-HKSCS": "Big5", "SHIFT_JIS": "Shift_JIS", "SJIS": "Shift_JIS", "MS932": "Shift_JIS", "CP932": "Shift_JIS", WINDOWS_31J: "Shift_JIS",
  "EUC-KR": "EUC-KR", "EUC-JP": "EUC-JP",
};
const SCRIPT_SAMPLE_BYTES = 8192;
const CONFIDENT_SCORE = 0.25;
const CONFIDENT_MARGIN = 0.15;

export const familyOf = (encoding: string): string => FAMILY_OF[encoding.toUpperCase()] ?? encoding;

function scriptProfile(text: string) {
  let han = 0, common = 0, top = 0, jpKanji = 0, kana = 0, hangul = 0, commonHangul = 0, fffd = 0, other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0)!;
    if (c < 0x80) continue;
    if (c >= 0x3040 && c <= 0x30ff) kana++;
    else if (c >= 0xac00 && c <= 0xd7a3) {
      hangul++;
      if (COMMON_HANGUL.has(ch)) commonHangul++;
    } else if ((c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0x20000 && c <= 0x3134f)) {
      han++;
      if (COMMON_HAN.has(ch)) common++;
      if (TOP_HAN.has(ch)) top++;
      if (JP_KANJI.has(ch)) jpKanji++;
    } else if (c === 0xfffd) fffd++;
    else other++;
  }
  return { han, common, top, jpKanji, kana, hangul, commonHangul, fffd, other };
}

/** Score every candidate family by decoding a sample of the first non-ASCII bytes under each. */
export function decideFamily(sample: Buffer, families: ReadonlySet<string>): { family: string | null; confident: boolean } {
  let start = 0;
  while (start < sample.length && sample[start] < 0x80) start++;
  const slice = sample.subarray(start, Math.min(sample.length, start + SCRIPT_SAMPLE_BYTES));
  const scores: [string, number][] = [];
  for (const [family, enc] of FAMILY_REPRESENTATIVES) {
    if (!families.has(family)) continue;
    let text: string;
    try { text = decodeToUtf8(slice, enc); } catch { continue; }
    const p = scriptProfile(text);
    const nonAscii = p.han + p.kana + p.hangul + p.fffd + p.other;
    if (!nonAscii) { scores.push([family, 0]); continue; }
    const kana = p.kana / nonAscii, hangul = p.hangul / nonAscii;
    // Common hanzi are strong evidence, but GBK hanzi rows overlap the Hangul rows of EUC-KR, so script
    // bonuses only count when the decoded script itself looks real: kana capped below a strong hanzi score,
    // Hangul gated by its own frequency skew.
    // Frequency carries twice the weight of commonness: GBK text read as Big5 still looks "common".
    let score = p.common / Math.max(1, p.han) + (2 * p.top) / Math.max(1, p.han) - (2 * p.fffd) / nonAscii;
    // Script bonuses need enough evidence: a handful of noise syllables can hit the common set by chance.
    if ((family === "Shift_JIS" || family === "EUC-JP") && p.kana >= 4) {
      // Kana rows are shared with GB2312, so the kanji decide: real Japanese kanji are common words.
      score += Math.min(kana, 0.5) + p.jpKanji / Math.max(1, p.han);
    }
    if (family === "EUC-KR" && p.hangul >= 3) {
      const pure = p.commonHangul / p.hangul;
      score += hangul * ((p.hangul >= 8 && pure >= 0.2) || pure >= 0.5 ? 1.5 : 0.2);
    }
    scores.push([family, score]);
  }
  scores.sort((a, b) => b[1] - a[1]);
  const [best, bestScore] = scores[0] ?? [null, 0];
  const second = scores[1]?.[1] ?? 0;
  return { family: best, confident: scores.length > 1 && bestScore >= CONFIDENT_SCORE && bestScore - second >= CONFIDENT_MARGIN };
}

/** Reorder candidates so the chosen family comes first; stable, so narrowest-first order holds inside it. */
export function preferFamily<T extends string>(order: readonly T[], family: string | null): T[] {
  if (!family) return [...order];
  return order.map((c, i) => ({ c, i, rank: familyOf(c) === family ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.i - b.i).map((x) => x.c);
}

export interface ClassifyConfig {
  sourceEncoding?: string | null;
  autoCandidates?: string[];
  force?: boolean;
}

export interface ClassifyOptions {
  /** Stop after the first candidate that round-trips. `read`, `write` and `edit` keep the exhaustive
   * candidate list for `/charset-init`; read-only consumers such as `grep` only need the verdict. */
  exhaustive?: boolean;
  /** Try these candidates first, in the given order, before the remaining automatic ones. */
  candidateOrder?: readonly string[];
}

export const DEFAULT_AUTO_CANDIDATES: string[] = [...AUTO_CJK_CANDIDATES];
/** Buffers larger than 512KB short-circuit after the first matching candidate. */
export const FULL_SCAN_LIMIT = 512 * 1024;
export const NUL_PROBE_LIMIT = 8192;

const startsWith = (b: Buffer, sig: number[]): boolean => {
  for (let i = 0; i < sig.length; i++) if (b[i] !== sig[i]) return false;
  return true;
};

/** Check for NUL (0x00) bytes within the first `limit` bytes using native Buffer.includes. */
export function containsNul(b: Buffer, limit = NUL_PROBE_LIMIT): boolean {
  const n = Math.min(b.length, limit);
  return b.subarray(0, n).includes(0);
}

/** Check whether all bytes are ASCII (<= 0x7F) using Node's native C++ SIMD implementation. */
export function isAllAscii(b: Buffer): boolean {
  return isAscii(b);
}

/** Validate the entire buffer as strict UTF-8 using Node's native C++ SIMD implementation without heap string allocation. */
export function isValidUtf8Strict(b: Buffer): boolean {
  return isUtf8(b);
}

/** Check whether decoding and re-encoding under enc reproduces the exact input bytes without U+FFFD. */
export function exactRoundTrip(b: Buffer, enc: string): boolean {
  try {
    const text = iconv.decode(b, enc);
    if (text.includes("\ufffd")) return false;
    return Buffer.compare(iconv.encode(text, enc), b) === 0;
  } catch {
    return false;
  }
}

function decodeHasFffd(b: Buffer, enc: string): boolean {
  try {
    return iconv.decode(b, enc).includes("\ufffd");
  } catch {
    return true;
  }
}

function normalizeCandidates(list: string[] | undefined): string[] {
  const src = list && list.length ? list : DEFAULT_AUTO_CANDIDATES;
  const out: string[] = [];
  for (const e of src) {
    let n: string;
    try {
      n = normalizeEncoding(e);
    } catch {
      continue;
    }
    if (isSingleByteEncoding(n) || isStatefulEncoding(n)) continue;
    if (!AUTO_CJK_CANDIDATES.includes(n as (typeof AUTO_CJK_CANDIDATES)[number])) continue;
    if (!out.includes(n)) out.push(n);
  }
  return out.length ? out : [...DEFAULT_AUTO_CANDIDATES];
}

/** Check that a UTF-16 byte body is well-formed: even length and no unpaired surrogate code units. */
function isValidUtf16Body(body: Buffer, littleEndian: boolean): boolean {
  if (body.length % 2 !== 0) return false;
  const unitAt = (i: number) =>
    littleEndian ? body[i]! | (body[i + 1]! << 8) : (body[i]! << 8) | body[i + 1]!;
  for (let i = 0; i < body.length; i += 2) {
    const unit = unitAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 4 > body.length) return false;
      const next = unitAt(i + 2);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i += 2;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function configVerdict(b: Buffer, enc: string, reason: "force" | "undecidable"): Verdict {
  return {
    kind: "config",
    encoding: enc,
    ambiguous: false,
    hasFffd: decodeHasFffd(b, enc),
    candidates: [enc],
    exhaustive: true,
    bom: false,
    configReason: reason,
  };
}

// Deciding one buffer twice inside one operation (rule inference, then the read plan) is common; the
// verdict is a pure function of the bytes and the options, so identical buffers share it. Weak keys let
// the entries die with their buffers.
const verdictMemo = new WeakMap<Buffer, Map<string, Verdict>>();

export function classifyBuffer(B: Buffer, cfg: ClassifyConfig | null = null, opts: ClassifyOptions = {}): Verdict {
  const memoKey = `${cfgKeyPart(cfg)}\u0000${opts.exhaustive === false ? 0 : 1}\u0000${opts.candidateOrder?.join(",") ?? ""}`;
  let perBuffer = verdictMemo.get(B);
  const hit = perBuffer?.get(memoKey);
  if (hit) return hit;
  const verdict = classifyUncached(B, cfg, opts);
  (perBuffer ??= new Map()).set(memoKey, verdict);
  verdictMemo.set(B, perBuffer);
  return verdict;
}

/** The BOM, NUL, ASCII and strict UTF-8 checks that precede any candidate round-trip, as a verdict.
 * null means the bytes need candidate testing. Mirrors the start of the original classification order. */
export function quickKind(B: Buffer): Verdict | null {
  if (B.length === 0) return { kind: "utf8", encoding: "UTF-8", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false };
  if (startsWith(B, [0xef, 0xbb, 0xbf])) {
    if (!isValidUtf8Strict(B.subarray(3))) return { kind: "unknown", encoding: "UNKNOWN", ambiguous: false, hasFffd: true, candidates: [], exhaustive: true, bom: true };
    return { kind: "utf8-bom", encoding: "UTF-8", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: true };
  }
  if (startsWith(B, [0xff, 0xfe, 0x00, 0x00]) || startsWith(B, [0x00, 0x00, 0xfe, 0xff])) return { kind: "binary", encoding: "BINARY", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false };
  if (startsWith(B, [0xff, 0xfe])) {
    if (!isValidUtf16Body(B.subarray(2), true)) return { kind: "unknown", encoding: "UNKNOWN", ambiguous: false, hasFffd: true, candidates: [], exhaustive: true, bom: true };
    return { kind: "utf16le", encoding: "UTF-16LE", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: true };
  }
  if (startsWith(B, [0xfe, 0xff])) {
    if (!isValidUtf16Body(B.subarray(2), false)) return { kind: "unknown", encoding: "UNKNOWN", ambiguous: false, hasFffd: true, candidates: [], exhaustive: true, bom: true };
    return { kind: "utf16be", encoding: "UTF-16BE", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: true };
  }
  if (containsNul(B)) return { kind: "binary", encoding: "BINARY", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false };
  if (isAllAscii(B)) return { kind: "ascii", encoding: "UTF-8", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false };
  if (isValidUtf8Strict(B)) return { kind: "utf8", encoding: "UTF-8", ambiguous: false, hasFffd: false, candidates: [], exhaustive: true, bom: false };
  return null;
}

function classifyUncached(B: Buffer, cfg: ClassifyConfig | null, opts: ClassifyOptions): Verdict {
  const exhaustiveWanted = opts.exhaustive !== false;
  const quick = quickKind(B);
  if (quick) {
    // Order preserved from the original classifier: empty, BOM and NUL verdicts stand; force then wins
    // over plain ASCII and UTF-8 text.
    if (B.length > 0 && !quick.bom && quick.kind !== "binary" && cfg?.force && cfg.sourceEncoding) {
      let pref: string | null = null;
      try { pref = normalizeEncoding(cfg.sourceEncoding); } catch { pref = null; }
      if (pref) return configVerdict(B, pref, "force");
    }
    return quick;
  }
  let pref: string | null = null;
  if (cfg?.sourceEncoding) {
    try {
      pref = normalizeEncoding(cfg.sourceEncoding);
    } catch {
      pref = null;
    }
  }

  if (cfg?.force && pref) return configVerdict(B, pref, "force");

  const cands = normalizeCandidates(cfg?.autoCandidates);
  if (pref && !cands.includes(pref)) {
    if (isSingleByteEncoding(pref) || isStatefulEncoding(pref)) return configVerdict(B, pref, "undecidable");
  }
  const preferred = opts.candidateOrder?.filter((c) => cands.includes(c)) ?? [];
  let order: string[] = pref && cands.includes(pref)
    ? [pref, ...cands.filter((c) => c !== pref)]
    : preferred.length ? [...preferred, ...cands.filter((c) => !preferred.includes(c))] : cands;
  // Without a declared preference, let the decoded sample choose the family before the round-trip loop.
  let family: string | null = null;
  let crossFamilyAmbiguous = false;
  if (!(pref && cands.includes(pref)) && new Set(cands.map(familyOf)).size > 1) {
    const decision = decideFamily(B, new Set(cands.map(familyOf)));
    family = decision.family;
    if (decision.confident) order = preferFamily(order, family);
    else crossFamilyAmbiguous = true;
  }
  const pass: string[] = [];
  let exhaustive = true;
  for (let i = 0; i < order.length; i++) {
    const e = order[i];
    if (!exactRoundTrip(B, e)) continue;
    pass.push(e);
    if (pref && e === pref) {
      exhaustive = false;
      break;
    }
    // Large files and read-only callers stop at the first lossless candidate.
    if (B.length > FULL_SCAN_LIMIT || !exhaustiveWanted) {
      exhaustive = false;
      break;
    }
  }
  if (pass.length === 0) {
    if (pref && !cands.includes(pref))
      return { ...configVerdict(B, pref, "undecidable"), kind: "config" };
    return { kind: "unknown", encoding: "UNKNOWN", ambiguous: false, hasFffd: true, candidates: [], exhaustive: true, bom: false };
  }
  const chosen = pref && pass.includes(pref) ? pref : pass[0];
  return {
    kind: "cjk",
    encoding: chosen,
    ambiguous: exhaustive ? pass.length > 1 : pass.length > 1 || order.length > pass.length,
    hasFffd: false,
    candidates: pass,
    exhaustive,
    bom: false,
    family,
    crossFamilyAmbiguous,
  };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  verdict: Verdict;
  /** True when the caller asked for a non-exhaustive scan; an exhaustive request must recompute. */
  limited: boolean;
}
const fileCache = new Map<string, CacheEntry>();
const CFG_SEP = "\u0000";

function cfgKeyPart(cfg: ClassifyConfig | null): string {
  if (!cfg) return "-";
  return `${cfg.sourceEncoding ?? "-"}|${(cfg.autoCandidates ?? []).join(",")}|${cfg.force ? 1 : 0}`;
}

export function classifyFileCached(absPath: string, cfg: ClassifyConfig | null, opts: ClassifyOptions = {}): Verdict {
  const key = cacheKey(absPath, cfg);
  const exhaustiveWanted = opts.exhaustive !== false;
  let st;
  try {
    st = statSync(absPath);
  } catch {
    return classifyBuffer(Buffer.alloc(0), cfg, opts);
  }
  const hit = fileCache.get(key);
  // A verdict produced for a non-exhaustive request cannot answer an exhaustive one. Early exits
  // chosen by the classifier itself (configured preference, files over the full-scan limit) are final.
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && (!hit.limited || !exhaustiveWanted)) return hit.verdict;
  const verdict = classifyBuffer(readFileSync(absPath), cfg, opts);
  store(key, st, verdict, !exhaustiveWanted);
  return verdict;
}

function cacheKey(absPath: string, cfg: ClassifyConfig | null): string {
  return normalizePathKey(absPath) + CFG_SEP + cfgKeyPart(cfg);
}

function store(key: string, st: { mtimeMs: number; size: number }, verdict: Verdict, limited = false): void {
  fileCache.set(key, { mtimeMs: st.mtimeMs, size: st.size, verdict, limited });
  if (fileCache.size > 20000) {
    for (const k of [...fileCache.keys()].slice(0, 10000)) fileCache.delete(k);
  }
}

export function clearClassifyCache(): void {
  fileCache.clear();
}

export function invalidateClassifyCache(absPath: string): void {
  const target = normalizePathKey(absPath);
  for (const k of [...fileCache.keys()]) if (k.split(CFG_SEP)[0] === target) fileCache.delete(k);
}

export function describeVerdict(v: Verdict): string {
  const bits = [`${v.kind}:${v.encoding}`];
  if (v.ambiguous) bits.push(`候选=${v.candidates.join(">") || "多"}`);
  if (v.hasFffd) bits.push("含U+FFFD");
  return bits.join(" ");
}
