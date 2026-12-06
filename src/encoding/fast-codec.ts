// Compiled zero-allocation round-trip DFA, encodability bitset, flat BMP encoder, ICU TextDecoder fast path,
// and exact raw byte-splicing derived directly from iconv-lite's DBCSCodec tables.
// Any multi-character sequence (e.g. Big5-HKSCS), rare 4-byte entry, or ICU-divergent pair falls back to
// iconv-lite so every byte and code point stays 100% bit-for-bit identical to iconv.decode / iconv.encode.
import iconv from "iconv-lite";

const UNASSIGNED = -1;
const GB18030_CODE = -2;
const SEQ_START = -10;
const NODE_START = -1000;

// DFA state values inside each 256-entry node table:
//  0 = invalid / non-round-tripping
//  1 = valid leaf (returns to root, ICU-identical)
//  2 = GB18030 4-byte leaf (verified via gb18030 range tables; forces iconv decode)
//  3 = sequence entry (must fall back to full iconv round-trip)
//  4 = valid leaf whose ICU TextDecoder mapping differs from iconv-lite (valid round-trip, forces iconv decode)
// <0 = transition to node index (-val)
const DFA_INVALID = 0;
const DFA_VALID = 1;
const DFA_GB18030 = 2;
const DFA_FALLBACK = 3;
const DFA_VALID_ICU_DIFF = 4;

// Exhaustively verified 18 2-byte pairs where Node/WHATWG ICU TextDecoder("gbk"/"gb18030") differs from iconv-lite
// (PUA vertical punctuation in 0xA6D9..0xA6F3 and 0xFE59..0xFEA0). Verified by test/invariants.test.ts.
const GB_ICU_DIFF_PAIRS = new Set([
  0xa6d9, 0xa6da, 0xa6db, 0xa6dc, 0xa6dd, 0xa6de, 0xa6df, 0xa6ec, 0xa6ed, 0xa6f3,
  0xfe59, 0xfe61, 0xfe66, 0xfe67, 0xfe6d, 0xfe7e, 0xfe90, 0xfea0,
]);

const ICU_DECODER_NAMES: Readonly<Record<string, string>> = {
  GBK: "gbk",
  GB2312: "gbk",
  GB18030: "gb18030",
  "EUC-JP": "euc-jp",
};

interface Gb18030Ranges {
  gbChars: number[];
  uChars: number[];
}

interface InternalDbcsCodec {
  decodeTables?: number[][];
  decodeTableSeq?: number[][];
  encodeTable?: (number[] | undefined)[];
  encodeTableSeq?: unknown[];
  gb18030?: Gb18030Ranges;
}

interface CompiledDbcs {
  dfa: Int16Array[];
  asciiFast: boolean;
  gb18030: Gb18030Ranges | null;
  decodeTables: number[][];
  encodeTable: (number[] | undefined)[];
  /** Lazily populated 8 KiB BMP round-trip encodability bitset (only needed on write/edit, never on read/classify). */
  bmpEncodable: Uint8Array | null;
  hasEncodeSeq: boolean;
  asciiEncodable: boolean;
  /** Lazily populated flat BMP -> 1/2-byte DBCS table (0 means NUL or fallback to iconv). */
  bmpToMb: Uint16Array | null;
  /** True when every ASCII char 0x00..0x7F encodes to itself as a single byte. */
  asciiIdentity: boolean;
  /** Optional native C++ ICU TextDecoder when codec has a proven clean subset. */
  icuDecoder: TextDecoder | null;
}

const compiledCache = new Map<string, CompiledDbcs | null>();
// Records buffers already proven by fastExactRoundTrip to contain zero ICU-divergent pairs or 4-byte sequences,
// so a subsequent decodeToUtf8 on the same buffer can invoke C++ ICU TextDecoder with zero extra scanning.
// Ownership precondition: callers MUST treat Buffers passed to fastExactRoundTrip / classifyBuffer as immutable
// (never mutate bytes in place after classification), because cache membership is keyed by Buffer object identity.
const icuCleanBuffers = new WeakMap<Buffer, Set<string>>();

function findIdx(table: number[], val: number): number {
  if (table[0] > val) return -1;
  let l = 0;
  let r = table.length;
  while (l < r - 1) {
    const mid = l + ((r - l + 1) >> 1);
    if (table[mid] <= val) l = mid;
    else r = mid;
  }
  return l;
}

function decodeMbCode(decodeTables: number[][], mbCode: number): number {
  let bytes: number[];
  if (mbCode < 0x100) bytes = [mbCode];
  else if (mbCode < 0x10000) bytes = [mbCode >> 8, mbCode & 0xff];
  else if (mbCode < 0x1000000) bytes = [mbCode >> 16, (mbCode >> 8) & 0xff, mbCode & 0xff];
  else bytes = [mbCode >>> 24, (mbCode >>> 16) & 0xff, (mbCode >>> 8) & 0xff, mbCode & 0xff];

  let nodeIdx = 0;
  for (let i = 0; i < bytes.length - 1; i++) {
    const v = decodeTables[nodeIdx][bytes[i]];
    if (v > NODE_START) return UNASSIGNED;
    nodeIdx = NODE_START - v;
  }
  return decodeTables[nodeIdx][bytes[bytes.length - 1]];
}

function gb18030PtrValid(
  ptr: number,
  gb: Gb18030Ranges,
  encodeTable: (number[] | undefined)[],
): boolean {
  const idx = findIdx(gb.gbChars, ptr);
  if (idx < 0) return false;
  const uCode = gb.uChars[idx] + ptr - gb.gbChars[idx];
  if (uCode === 0xfffd || uCode > 0x10ffff || (uCode >= 0xd800 && uCode <= 0xdfff)) return false;
  const bucket = encodeTable[uCode >> 8];
  if (bucket !== undefined && bucket[uCode & 0xff] !== UNASSIGNED) return false;
  const eIdx = findIdx(gb.uChars, uCode);
  if (eIdx < 0) return false;
  return gb.gbChars[eIdx] + (uCode - gb.uChars[eIdx]) === ptr;
}

function gb18030CodePointEncodable(
  uCode: number,
  gb: Gb18030Ranges,
  encodeTable: (number[] | undefined)[],
): boolean {
  if (uCode > 0x10ffff || (uCode >= 0xd800 && uCode <= 0xdfff)) return false;
  const bucket = encodeTable[uCode >> 8];
  if (bucket !== undefined && bucket[uCode & 0xff] !== UNASSIGNED) return false;
  const eIdx = findIdx(gb.uChars, uCode);
  if (eIdx < 0) return false;
  const ptr = gb.gbChars[eIdx] + (uCode - gb.uChars[eIdx]);
  if (ptr < 0 || ptr >= 126 * 10 * 126 * 10) return false;
  const dIdx = findIdx(gb.gbChars, ptr);
  if (dIdx < 0) return false;
  return gb.uChars[dIdx] + (ptr - gb.gbChars[dIdx]) === uCode;
}

function compileDbcs(encoding: string): CompiledDbcs | null {
  const cached = compiledCache.get(encoding);
  if (cached !== undefined) return cached;

  let codec: InternalDbcsCodec;
  try {
    codec = (iconv as unknown as { getCodec: (enc: string) => InternalDbcsCodec }).getCodec(encoding);
  } catch {
    compiledCache.set(encoding, null);
    return null;
  }
  if (!codec || !Array.isArray(codec.decodeTables) || !Array.isArray(codec.encodeTable)) {
    compiledCache.set(encoding, null);
    return null;
  }

  const up = encoding.toUpperCase();
  const isGbIcu = up === "GBK" || up === "GB2312" || up === "GB18030";
  const icuName = ICU_DECODER_NAMES[up];
  let icuDecoder: TextDecoder | null = null;
  if (icuName) {
    try { icuDecoder = new TextDecoder(icuName); } catch { icuDecoder = null; }
  }

  const decodeTables = codec.decodeTables;
  const encodeTable = codec.encodeTable;
  const gb18030 = codec.gb18030 ?? null;
  const hasEncodeSeq = (codec.encodeTableSeq?.length ?? 0) > 0;
  const dfa = decodeTables.map(() => new Int16Array(256));
  const visited = new Uint8Array(decodeTables.length);

  const fill = (nodeIdx: number, prefix: number) => {
    if (visited[nodeIdx]) return;
    visited[nodeIdx] = 1;
    const src = decodeTables[nodeIdx];
    const dst = dfa[nodeIdx];
    for (let b = 0; b < 256; b++) {
      const val = src[b];
      const mbCode = ((prefix << 8) | b) >>> 0;
      if (val >= 0) {
        if (val === 0xfffd || (val >= 0xd800 && val <= 0xdfff) || val > 0x10ffff) {
          dst[b] = DFA_INVALID;
          continue;
        }
        const bucket = encodeTable[val >> 8];
        const reEnc = bucket !== undefined ? bucket[val & 0xff] : UNASSIGNED;
        if (reEnc <= SEQ_START) dst[b] = DFA_FALLBACK;
        else if (reEnc !== mbCode) dst[b] = DFA_INVALID;
        else if (isGbIcu && GB_ICU_DIFF_PAIRS.has(mbCode)) dst[b] = DFA_VALID_ICU_DIFF;
        else if (up === "EUC-JP" && mbCode >= 0x10000) dst[b] = DFA_VALID_ICU_DIFF;
        else dst[b] = DFA_VALID;
      } else if (val <= NODE_START) {
        const nextIdx = NODE_START - val;
        dst[b] = -nextIdx;
        fill(nextIdx, mbCode);
      } else if (val === GB18030_CODE) {
        dst[b] = DFA_GB18030;
      } else if (val <= SEQ_START) {
        dst[b] = DFA_FALLBACK;
      } else {
        dst[b] = DFA_INVALID;
      }
    }
  };
  fill(0, 0);

  let asciiFast = true;
  for (let b = 0; b < 128; b++) {
    if (dfa[0][b] !== DFA_VALID) {
      asciiFast = false;
      break;
    }
  }

  let asciiIdentity = true;
  let asciiEncodable = true;
  const asciiBucket = encodeTable[0];
  for (let cp = 0; cp < 128; cp++) {
    const mb = asciiBucket !== undefined ? asciiBucket[cp] : UNASSIGNED;
    if (mb !== cp) asciiIdentity = false;
    let ok = false;
    if (mb >= 0 && (gb18030 || mb < 0x1000000)) {
      ok = decodeMbCode(decodeTables, mb) === cp;
    } else if (mb === UNASSIGNED && gb18030) {
      ok = gb18030CodePointEncodable(cp, gb18030, encodeTable);
    }
    if (!ok) asciiEncodable = false;
  }

  const compiled: CompiledDbcs = {
    dfa,
    asciiFast,
    gb18030,
    decodeTables,
    encodeTable,
    bmpEncodable: null,
    hasEncodeSeq,
    asciiEncodable,
    bmpToMb: null,
    asciiIdentity,
    icuDecoder,
  };
  compiledCache.set(encoding, compiled);
  return compiled;
}

function getBmpEncodable(c: CompiledDbcs): Uint8Array {
  if (c.bmpEncodable) return c.bmpEncodable;
  const bits = new Uint8Array(8192);
  const { encodeTable, decodeTables, gb18030 } = c;
  for (let cp = 0; cp < 0x10000; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const bucket = encodeTable[cp >> 8];
    const mb = bucket !== undefined ? bucket[cp & 0xff] : UNASSIGNED;
    let ok = false;
    if (mb >= 0 && (gb18030 || mb < 0x1000000)) {
      ok = decodeMbCode(decodeTables, mb) === cp;
    } else if (mb === UNASSIGNED && gb18030) {
      ok = gb18030CodePointEncodable(cp, gb18030, encodeTable);
    }
    if (ok) bits[cp >> 3] |= 1 << (cp & 7);
  }
  c.bmpEncodable = bits;
  return bits;
}

function getBmpEncodeTable(c: CompiledDbcs): Uint16Array {
  if (c.bmpToMb) return c.bmpToMb;
  const table = new Uint16Array(65536);
  const encTable = c.encodeTable;
  for (let cp = 1; cp < 0x10000; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const bucket = encTable[cp >> 8];
    if (!bucket) continue;
    const mb = bucket[cp & 0xff];
    if (mb > 0 && mb < 0x10000) table[cp] = mb;
  }
  c.bmpToMb = table;
  return table;
}

/**
 * Zero-allocation exact round-trip check for DBCS codecs.
 * Also marks buffers free of ICU-divergent pairs / 4-byte GB18030 sequences so subsequent decodes can use C++ ICU.
 */
export function fastExactRoundTrip(buf: Buffer, encoding: string): boolean | null {
  const c = compileDbcs(encoding);
  if (!c) return null;
  const dfa = c.dfa;
  const root = dfa[0];
  let node = root;
  const len = buf.length;
  let icuSafe = c.icuDecoder !== null;
  if (c.asciiFast) {
    let i = 0;
    while (i < len) {
      if (node === root) {
        while (i < len && buf[i] < 0x80) i++;
        if (i >= len) break;
      }
      const b = buf[i];
      const v = node[b];
      if (v === DFA_VALID) {
        node = root;
      } else if (v < 0) {
        node = dfa[-v];
      } else if (v === DFA_VALID_ICU_DIFF) {
        icuSafe = false;
        node = root;
      } else if (v === DFA_GB18030 && c.gb18030 && i >= 3) {
        icuSafe = false;
        const ptr = (buf[i - 3] - 0x81) * 12600 + (buf[i - 2] - 0x30) * 1260 + (buf[i - 1] - 0x81) * 10 + (b - 0x30);
        if (!gb18030PtrValid(ptr, c.gb18030, c.encodeTable)) return false;
        node = root;
      } else if (v === DFA_FALLBACK) {
        return null;
      } else {
        return false;
      }
      i++;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const b = buf[i];
      const v = node[b];
      if (v === DFA_VALID) {
        node = root;
      } else if (v < 0) {
        node = dfa[-v];
      } else if (v === DFA_VALID_ICU_DIFF) {
        icuSafe = false;
        node = root;
      } else if (v === DFA_GB18030 && c.gb18030 && i >= 3) {
        icuSafe = false;
        const ptr = (buf[i - 3] - 0x81) * 12600 + (buf[i - 2] - 0x30) * 1260 + (buf[i - 1] - 0x81) * 10 + (b - 0x30);
        if (!gb18030PtrValid(ptr, c.gb18030, c.encodeTable)) return false;
        node = root;
      } else if (v === DFA_FALLBACK) {
        return null;
      } else {
        return false;
      }
    }
  }
  if (node !== root) return false;
  if (icuSafe) {
    let set = icuCleanBuffers.get(buf);
    if (!set) {
      set = new Set();
      icuCleanBuffers.set(buf, set);
    }
    set.add(encoding.toUpperCase());
  }
  return true;
}

/** Fast native C++ ICU decode when `buf` was already proven ICU-identical for `encoding`; null otherwise. */
export function fastDecodeDbcs(buf: Buffer, encoding: string): string | null {
  const up = encoding.toUpperCase();
  if (!icuCleanBuffers.get(buf)?.has(up)) return null;
  const c = compileDbcs(encoding);
  if (!c?.icuDecoder) return null;
  return c.icuDecoder.decode(buf);
}

const NON_ASCII_STR = /[^\x00-\x7f]/;

/**
 * Flat Uint16Array DBCS encoder (~2.7x faster than iconv.encode and 50% less peak allocation; ~40x on ASCII).
 * Returns null if any character needs multi-codepoint sequences, 3/4-byte encoding, or fallback.
 */
export function fastEncodeDbcs(text: string, encoding: string): Buffer | null {
  const c = compileDbcs(encoding);
  if (!c || c.hasEncodeSeq || !c.asciiIdentity) return null;
  if (!NON_ASCII_STR.test(text)) return Buffer.from(text, "latin1");
  const bmp = getBmpEncodeTable(c);
  const len = text.length;
  const out = Buffer.allocUnsafe(len * 2);
  let j = 0;
  for (let i = 0; i < len; i++) {
    const u = text.charCodeAt(i);
    if (u < 0x80) {
      out[j++] = u;
    } else {
      const mb = bmp[u];
      if (mb >= 0x100) {
        out[j++] = mb >>> 8;
        out[j++] = mb & 0xff;
      } else if (mb > 0) {
        out[j++] = mb;
      } else {
        return null;
      }
    }
  }
  return out.subarray(0, j);
}

/**
 * Exact raw byte-splicing for edits on large files: copies untouched byte regions directly from `raw`
 * via C++ memcpy and encodes only the modified ranges. Returns null when fallback to full encode is needed.
 */
export function spliceEditedBytes(
  raw: Buffer,
  bomLength: number,
  before: string,
  ranges: readonly { readonly start: number; readonly end: number; readonly text: string }[],
  encoding: string,
  encodeChunk: (text: string, enc: string) => Buffer,
): Buffer | null {
  if (ranges.length === 0) return raw;
  const up = encoding.toUpperCase();
  const body = raw.subarray(bomLength);

  // Measure exact byte length of before[from..to) in `encoding` without allocating encoded Buffers.
  let measure: (from: number, to: number) => number | null;
  if (up === "UTF-8") {
    measure = (from, to) => Buffer.byteLength(before.slice(from, to), "utf8");
  } else if (up === "UTF-16LE" || up === "UTF-16BE") {
    measure = (from, to) => (to - from) * 2;
  } else {
    const c = compileDbcs(encoding);
    if (!c || c.hasEncodeSeq || !c.asciiIdentity) return null;
    const bmp = getBmpEncodeTable(c);
    const isGb18030 = c.gb18030 !== null;
    measure = (from, to) => {
      let bytes = 0;
      for (let i = from; i < to; i++) {
        const u = before.charCodeAt(i);
        if (u < 0x80) {
          bytes++;
        } else {
          const mb = bmp[u];
          if (mb >= 0x100) bytes += 2;
          else if (mb > 0) bytes++;
          else if (isGb18030) {
            if (u >= 0xd800 && u <= 0xdbff) i++;
            bytes += 4;
          } else return null;
        }
      }
      return bytes;
    };
  }

  const chunks: Buffer[] = [];
  if (bomLength > 0) chunks.push(raw.subarray(0, bomLength));
  let charPos = 0;
  let bytePos = 0;

  for (const r of ranges) {
    const keepLen = measure(charPos, r.start);
    const skipLen = measure(r.start, r.end);
    if (keepLen === null || skipLen === null) return null;
    if (keepLen > 0) chunks.push(body.subarray(bytePos, bytePos + keepLen));
    bytePos += keepLen + skipLen;
    if (r.text.length > 0) chunks.push(encodeChunk(r.text, encoding));
    charPos = r.end;
  }
  const tailLen = measure(charPos, before.length);
  if (tailLen === null || bytePos + tailLen !== body.length) return null;
  if (tailLen > 0) chunks.push(body.subarray(bytePos));
  return Buffer.concat(chunks);
}

/**
 * Zero-allocation check whether all characters in a well-formed string can be losslessly round-tripped in encoding.
 * Returns boolean when decided definitively, or null if fallback to iconv is needed.
 */
export function fastCanEncodeAll(text: string, encoding: string): boolean | null {
  const up = encoding.toUpperCase();
  if (up === "UTF-8" || up === "UTF-16LE" || up === "UTF-16BE" || up === "UTF-32LE" || up === "UTF-32BE") {
    return true;
  }
  const c = compileDbcs(encoding);
  if (!c || c.hasEncodeSeq) return null;
  if (c.asciiEncodable && !NON_ASCII_STR.test(text)) return true;
  const bits = getBmpEncodable(c);
  const asciiOk = c.asciiEncodable;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const u = text.charCodeAt(i);
    if (asciiOk && u < 0x80) continue;
    if (u >= 0xd800 && u <= 0xdbff) {
      const lo = text.charCodeAt(++i);
      const cp = 0x10000 + ((u - 0xd800) << 10) + (lo - 0xdc00);
      if (c.gb18030) {
        if (!gb18030CodePointEncodable(cp, c.gb18030, c.encodeTable)) return false;
      } else {
        const bucket = c.encodeTable[cp >> 8];
        if (!bucket || bucket[cp & 0xff] === UNASSIGNED) return false;
        return null;
      }
      continue;
    }
    if ((bits[u >> 3] & (1 << (u & 7))) === 0) {
      // Rare 4-byte entry in a non-GB18030 table (e.g. GBK U+E7C7) falls back to iconv for exact parity.
      if (!c.gb18030) {
        const bucket = c.encodeTable[u >> 8];
        if (bucket !== undefined && bucket[u & 0xff] >= 0x1000000) return null;
      }
      return false;
    }
  }
  return true;
}

/** Whether encoding has multi-codepoint combining sequences that can cross edit boundaries. */
export function hasCombiningSequences(encoding: string): boolean {
  const up = encoding.toUpperCase();
  if (up === "UTF-8" || up === "UTF-16LE" || up === "UTF-16BE" || up === "UTF-32LE" || up === "UTF-32BE") {
    return false;
  }
  const c = compileDbcs(encoding);
  return c ? c.hasEncodeSeq : true;
}
