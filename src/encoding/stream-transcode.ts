// Streaming shell output transcoder:
// 1. Buffer output up to sampleBytes (or stream end) and classify the sample via classifyBuffer.
// 2. Pass valid UTF-8, ASCII, BINARY, and unforced UNKNOWN through unchanged.
// 3. Decode non-UTF-8 text with an iconv stateful decoder to handle multi-byte sequences split across chunks.
import { isAscii, isUtf8 } from "node:buffer";
import iconv from "iconv-lite";
import { classifyBuffer, type Verdict } from "./classify";

export type TranscodeModeName = "passthrough" | "transcoded" | "binary-passthrough" | "empty";

export interface OutputTranscoderOptions {
  candidates: string[];
  /** Fallback encoding when byte classification is inconclusive (e.g., OS console codepage). */
  fallbackEncoding: string | null;
  /** Preferred candidate when multiple CJK encodings round-trip (project sourceEncoding). */
  priorityEncoding?: string | null;
  /** Explicit encoding override (e.g., configured encoding name or single-file dump encoding), applied only when non-UTF-8. */
  preferredEncoding?: string | null;
  sampleBytes?: number;
}

export interface TranscodeStats {
  mode: TranscodeModeName;
  encoding: string | null;
  inBytes: number;
  outBytes: number;
  lossy: boolean;
  verdict: Verdict | null;
  basis: string | null;
}

const DEFAULT_SAMPLE = 64 * 1024;

export interface OutputTranscoder {
  push(chunk: Buffer): Buffer;
  finish(): Buffer;
  stats(): TranscodeStats;
}

export function createOutputTranscoder(opts: OutputTranscoderOptions): OutputTranscoder {
  const sampleBytes = opts.sampleBytes ?? DEFAULT_SAMPLE;
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let decided = false;
  let preDecisionBytes = 0;
  let decoder: ReturnType<typeof iconv.getDecoder> | null = null;
  const stats: TranscodeStats = {
    mode: "passthrough",
    encoding: null,
    inBytes: 0,
    outBytes: 0,
    lossy: false,
    verdict: null,
    basis: null,
  };

  function firstNonAsciiIndex(buf: Buffer): number {
    for (let i = 0; i < buf.length; i++) if (buf[i] > 0x7f) return i;
    return -1;
  }

  function hasBinaryNulPrefix(buf: Buffer): boolean {
    const remaining = 8192 - preDecisionBytes;
    if (remaining <= 0) return false;
    return buf.subarray(0, Math.min(buf.length, remaining)).includes(0);
  }

  function decide(all: Buffer, isEof: boolean): boolean {
    if (all.length === 0) {
      decided = true;
      stats.mode = "empty";
      return true;
    }
    const emitRaw = (mode: TranscodeModeName, basis: string) => {
      decided = true;
      stats.mode = mode;
      stats.basis = basis;
      stats.outBytes += all.length;
      outBufs.push(all);
    };
    const cfg = {
      sourceEncoding: opts.priorityEncoding ?? opts.fallbackEncoding ?? "GB18030",
      autoCandidates: opts.candidates,
      force: false,
    };
    let sample = all.subarray(0, Math.min(all.length, sampleBytes));
    // Treat buffers ending with an incomplete UTF-8 multi-byte prefix as valid UTF-8 if the preceding bytes are valid.
    const truncated = incompleteUtf8Tail(sample);
    if (truncated > 0 && isUtf8Valid(sample.subarray(0, sample.length - truncated))) {
      emitRaw("passthrough", "输出为合法 UTF-8（尾部含截断多字节前缀）");
      return true;
    }
    // Only byte 0 of the stream can carry a BOM; if an ASCII prefix was already streamed out,
    // prepend a single ASCII space to the classification probe so mid-stream FF FE / EF BB BF bytes are never misread as BOMs.
    const probeClassify = (buf: Buffer) =>
      classifyBuffer(preDecisionBytes > 0 ? Buffer.concat([Buffer.from([0x20]), buf]) : buf, cfg);
    let v = probeClassify(sample);
    // A mid-stream cut at sampleBytes can slice a 2..4 byte CJK character in half, turning a valid CJK stream
    // into "unknown". Extend up to 3 bytes to land on a character boundary, or wait for more chunks before EOF.
    if (v.kind === "unknown" && !isEof) {
      for (let extra = 1; extra <= 3 && sampleBytes + extra <= all.length; extra++) {
        const wider = all.subarray(0, sampleBytes + extra);
        const wTrunc = incompleteUtf8Tail(wider);
        if (wTrunc > 0 && isUtf8Valid(wider.subarray(0, wider.length - wTrunc))) {
          emitRaw("passthrough", "输出为合法 UTF-8（尾部含截断多字节前缀）");
          return true;
        }
        const wv = probeClassify(wider);
        if (wv.kind !== "unknown") {
          sample = wider;
          v = wv;
          break;
        }
      }
      if (v.kind === "unknown" && all.length < sampleBytes + 3) {
        return false;
      }
    }
    // Pure ASCII is a common subset of UTF-8 and every legacy CJK encoding: before EOF, stream ASCII
    // chunks through immediately without locking the stream into passthrough, so non-ASCII GBK errors
    // arriving after 64 KB of English build logs still classify and transcode accurately.
    if (v.kind === "ascii" && !isEof && isAscii(all)) {
      stats.outBytes += all.length;
      outBufs.push(all);
      return true;
    }
    decided = true;
    stats.verdict = v;
    if (v.kind === "utf8" || v.kind === "utf8-bom" || v.kind === "ascii") {
      emitRaw("passthrough", `输出为合法 ${v.encoding}，原样透传`);
      return true;
    }
    if (v.kind === "binary") {
      emitRaw("binary-passthrough", "输出判定为 binary，不转码");
      return true;
    }
    if (v.kind === "unknown" && !opts.preferredEncoding) {
      emitRaw("binary-passthrough", "输出判定为 unknown，不转码");
      return true;
    }
    let enc: string | null = null;
    let basis = "";
    if (v.kind === "utf16le" || v.kind === "utf16be") {
      enc = v.encoding;
      basis = `检测到 ${enc} BOM`;
    } else if (opts.preferredEncoding && !isUtf8Valid(sample)) {
      enc = opts.preferredEncoding;
      basis = `按显式指定的 ${enc} 转码`;
    } else if (v.kind === "cjk") {
      enc = v.encoding;
      basis = `字节判定为 ${enc}（候选互校）`;
    } else if (v.kind === "config") {
      enc = v.encoding;
      basis = `按配置编码 ${enc} 转码`;
    } else if (opts.fallbackEncoding) {
      enc = opts.fallbackEncoding;
      basis = `字节未判定，回退至 ${enc}`;
    }
    if (!enc || !iconv.encodingExists(enc)) {
      emitRaw("binary-passthrough", enc ? `编码 "${enc}" 不受支持，原样透传` : "无可用目标编码，原样透传");
      return true;
    }
    try {
      decoder = iconv.getDecoder(enc);
    } catch {
      emitRaw("binary-passthrough", `获取编码 "${enc}" 解码器失败，原样透传`);
      return true;
    }
    stats.mode = "transcoded";
    stats.encoding = enc;
    stats.basis = basis;
    const text = decoder.write(all);
    pushOut(text);
    return true;
  }

  function pushOut(text: string): void {
    if (!text) return;
    if (text.includes("\uFFFD")) stats.lossy = true;
    const buf = Buffer.from(text, "utf-8");
    stats.outBytes += buf.length;
    outBufs.push(buf);
  }

  let outBufs: Buffer[] = [];

  return {
    push(chunk: Buffer): Buffer {
      stats.inBytes += chunk.length;
      outBufs = [];
      if (!decided) {
        if (pendingLen === 0 && chunk.length > 0) {
          // Fast C++ SIMD path: stream pure-ASCII chunks with zero buffering while checking the first 8192 bytes for NUL.
          if (isAscii(chunk)) {
            if (hasBinaryNulPrefix(chunk)) {
              decided = true;
              stats.mode = "binary-passthrough";
              stats.basis = "输出判定为 binary，不转码";
              stats.outBytes += chunk.length;
              return chunk;
            }
            preDecisionBytes += chunk.length;
            stats.outBytes += chunk.length;
            return chunk;
          }
          // Chunk mixes an ASCII prefix with non-ASCII bytes: flush the pure-ASCII prefix first so the
          // sampleBytes classification window always starts right at the first non-ASCII byte (never missing late GBK).
          const idx = firstNonAsciiIndex(chunk);
          if (idx > 0) {
            const asciiPrefix = chunk.subarray(0, idx);
            if (hasBinaryNulPrefix(asciiPrefix)) {
              decided = true;
              stats.mode = "binary-passthrough";
              stats.basis = "输出判定为 binary，不转码";
              stats.outBytes += chunk.length;
              return chunk;
            }
            preDecisionBytes += idx;
            stats.outBytes += idx;
            outBufs.push(asciiPrefix);
            chunk = chunk.subarray(idx);
          }
        }
        pending.push(chunk);
        pendingLen += chunk.length;
        if (pendingLen < sampleBytes) return outBufs.length ? Buffer.concat(outBufs) : Buffer.alloc(0);
        const all = Buffer.concat(pending, pendingLen);
        if (!decide(all, false)) {
          pending = [all];
          pendingLen = all.length;
          return outBufs.length ? Buffer.concat(outBufs) : Buffer.alloc(0);
        }
        pending = [];
        pendingLen = 0;
        return Buffer.concat(outBufs);
      }
      if (decoder) {
        pushOut(decoder.write(chunk));
        return Buffer.concat(outBufs);
      }
      stats.outBytes += chunk.length;
      return chunk;
    },

    finish(): Buffer {
      outBufs = [];
      if (!decided) {
        const all = pending.length ? Buffer.concat(pending, pendingLen) : Buffer.alloc(0);
        pending = [];
        pendingLen = 0;
        if (all.length === 0 && stats.inBytes > 0) {
          // Earlier pure-ASCII chunks were already streamed out; mark stream as passthrough instead of empty.
          decided = true;
          stats.mode = "passthrough";
          stats.basis = "输出为合法 UTF-8，原样透传";
          return Buffer.alloc(0);
        }
        decide(all, true);
        return Buffer.concat(outBufs);
      }
      if (decoder) {
        pushOut(decoder.end() ?? "");
        decoder = null;
      }
      return Buffer.concat(outBufs);
    },

    stats(): TranscodeStats {
      return { ...stats };
    },
  };
}

function isUtf8Valid(buf: Buffer): boolean {
  return isUtf8(buf);
}

/**
 * Return the byte length (1..3) of an incomplete RFC 3629 valid UTF-8 multi-byte prefix at the end of buf,
 * or 0 if the tail cannot be completed into a valid UTF-8 scalar value.
 * Rejects overlong prefixes (0xC0, 0xC1, 0xE0 0x80..0x9F, 0xF0 0x80..0x8F), UTF-16 surrogates (0xED 0xA0..0xBF),
 * and out-of-range leads (0xF4 0x90..0xBF, 0xF5..0xFF).
 */
export function incompleteUtf8Tail(buf: Buffer): number {
  const max = Math.min(3, buf.length);
  for (let k = max; k >= 1; k--) {
    const start = buf.length - k;
    const lead = buf[start];
    let need = 0;
    if (lead >= 0xc2 && lead <= 0xdf) need = 2;
    else if (lead >= 0xe0 && lead <= 0xef) need = 3;
    else if (lead >= 0xf0 && lead <= 0xf4) need = 4;
    else continue;
    if (k >= need) continue;
    if (k >= 2) {
      const b1 = buf[start + 1];
      if (lead === 0xe0 && (b1 < 0xa0 || b1 > 0xbf)) continue;
      if (lead === 0xed && (b1 < 0x80 || b1 > 0x9f)) continue;
      if (lead === 0xf0 && (b1 < 0x90 || b1 > 0xbf)) continue;
      if (lead === 0xf4 && (b1 < 0x80 || b1 > 0x8f)) continue;
      if ((b1 & 0xc0) !== 0x80) continue;
    }
    if (k === 3 && (buf[start + 2] & 0xc0) !== 0x80) continue;
    return k;
  }
  return 0;
}
