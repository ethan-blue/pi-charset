// Shared deterministic encoding classifier, EOL detector, JSONC parser, and project-hint reader
// used by both tools/scan-encoding.mjs and tools/pi-charset-cli.mjs so CLI tools never drift from src/encoding/classify.ts.
import fs from "node:fs";
import path from "node:path";
import { isAscii, isUtf8 } from "node:buffer";
import iconv from "iconv-lite";

export const CANDIDATES = ["GB18030", "GBK", "GB2312", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP"];
export const FAMILY_ORDER = ["GBK", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP", "GB18030"];

const startsWith = (b, sig) => b.length >= sig.length && sig.every((x, i) => b[i] === x);
const hasNul = (b, limit = 8192) => b.subarray(0, Math.min(b.length, limit)).includes(0);
const roundTrips = (b, e) => {
  try {
    const dec = iconv.decode(b, e, { stripBOM: false });
    return !dec.includes("\ufffd") && Buffer.compare(iconv.encode(dec, e), b) === 0;
  } catch {
    return false;
  }
};

export function stripJsonComments(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\" && n !== undefined) { out += n; i++; }
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; i--; continue; }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

export function normEnc(raw) {
  const s = String(raw || "UTF-8").trim().toUpperCase().replace(/_/g, "-");
  const map = {
    UTF8: "UTF-8",
    CP936: "GBK",
    MS936: "GBK",
    CP950: "Big5",
    BIG5: "Big5",
    SJIS: "Shift_JIS",
    CP932: "Shift_JIS",
    "SHIFT-JIS": "Shift_JIS",
    CP949: "EUC-KR",
    LATIN1: "ISO-8859-1",
  };
  return map[s] ?? String(raw).trim();
}

export function isValidUtf16Body(body, littleEndian) {
  if (body.length % 2 !== 0) return false;
  for (let i = 0; i < body.length; i += 2) {
    const u = littleEndian ? body[i] | (body[i + 1] << 8) : (body[i] << 8) | body[i + 1];
    if (u >= 0xd800 && u <= 0xdbff) {
      if (i + 2 >= body.length) return false;
      const v = littleEndian ? body[i + 2] | (body[i + 3] << 8) : (body[i + 2] << 8) | body[i + 3];
      if (v < 0xdc00 || v > 0xdfff) return false;
      i += 2;
    } else if (u >= 0xdc00 && u <= 0xdfff) {
      return false;
    }
  }
  return true;
}

let _commonSets = null;
function commonSets() {
  if (_commonSets) return _commonSets;
  const gbBytes = [];
  for (let lead = 0xb0; lead <= 0xd7; lead++) {
    const maxTrail = lead === 0xd7 ? 0xf9 : 0xfe;
    for (let trail = 0xa1; trail <= maxTrail; trail++) gbBytes.push(lead, trail);
  }
  const big5Bytes = [];
  for (let lead = 0xa4; lead <= 0xc6; lead++) {
    const maxTrail = lead === 0xc6 ? 0x7e : 0xfe;
    for (let trail = 0x40; trail <= maxTrail; trail++) {
      if (trail === 0x7f || (trail >= 0x7f && trail <= 0xa0)) continue;
      big5Bytes.push(lead, trail);
    }
  }
  const toSet = (text) => {
    const s = new Set();
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x4e00 && cp <= 0x9fff) s.add(cp);
    }
    return s;
  };
  _commonSets = {
    gbCommon: toSet(iconv.decode(Buffer.from(gbBytes), "GBK")),
    big5Common: toSet(iconv.decode(Buffer.from(big5Bytes), "Big5")),
  };
  return _commonSets;
}

function familyOf(enc) {
  if (enc === "GB18030" || enc === "GBK" || enc === "GB2312") return "gb";
  if (enc === "Big5") return "big5";
  if (enc === "Shift_JIS" || enc === "EUC-JP") return "jp";
  if (enc === "EUC-KR") return "kr";
  return enc;
}

function scoreDecodedSample(text, fam) {
  const { gbCommon, big5Common } = commonSets();
  let han = 0, commonHan = 0, kana = 0, hangul = 0, bad = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) continue;
    if (cp === 0xfffd || (cp >= 0xe000 && cp <= 0xf8ff) || cp < 0x20) { bad += 4; continue; }
    if (cp >= 0x3040 && cp <= 0x30ff) { kana++; continue; }
    if (cp >= 0xac00 && cp <= 0xd7a3) { hangul++; continue; }
    if (cp >= 0x4e00 && cp <= 0x9fff) {
      han++;
      if ((fam === "gb" && gbCommon.has(cp)) || (fam === "big5" && big5Common.has(cp))) commonHan++;
      else if (fam === "jp" && (gbCommon.has(cp) || big5Common.has(cp))) commonHan++;
    }
  }
  if (fam === "jp") return kana * 4 + commonHan * 1.5 - (han - commonHan) * 2 - bad * 3;
  if (fam === "kr") return hangul * 3 + commonHan - (han - commonHan) * 2 - bad * 3;
  return commonHan * 2 - (han - commonHan) * 2 - kana * 1.5 - hangul * 2 - bad * 3;
}

function pickBestCandidate(b, pass) {
  const fams = new Set(pass.map(familyOf));
  if (fams.size <= 1) return { enc: pass[0], familyWinner: null };
  let firstNonAscii = 0;
  while (firstNonAscii < b.length && b[firstNonAscii] <= 0x7f) firstNonAscii++;
  const sample = b.subarray(firstNonAscii, Math.min(b.length, firstNonAscii + 8192));
  let bestFam = null;
  let bestScore = -Infinity;
  let secondScore = -Infinity;
  for (const fam of fams) {
    const rep = pass.find((e) => familyOf(e) === fam);
    const sc = scoreDecodedSample(iconv.decode(sample, rep), fam);
    if (sc > bestScore) {
      secondScore = bestScore;
      bestScore = sc;
      bestFam = fam;
    } else if (sc > secondScore) {
      secondScore = sc;
    }
  }
  if (bestFam && bestScore > 0 && bestScore - secondScore >= 4) {
    const chosen = FAMILY_ORDER.find((e) => familyOf(e) === bestFam && pass.includes(e)) ?? pass.find((e) => familyOf(e) === bestFam);
    return { enc: chosen ?? pass[0], familyWinner: chosen ?? pass[0] };
  }
  return { enc: pass[0], familyWinner: null };
}

/** Deterministic byte classifier matching src/encoding/classify.ts semantics. */
export function classifyBufferCore(b, candidates = CANDIDATES, opts = {}) {
  if (b.length === 0) return { kind: "empty", enc: "UTF-8", pass: [], familyWinner: null };
  if (startsWith(b, [0x00, 0x00, 0xfe, 0xff]) || startsWith(b, [0xff, 0xfe, 0x00, 0x00])) {
    return { kind: "binary", enc: "BINARY", pass: [], familyWinner: null };
  }
  if (startsWith(b, [0xef, 0xbb, 0xbf])) {
    return isUtf8(b.subarray(3))
      ? { kind: "utf8-bom", enc: "UTF-8", pass: [], familyWinner: null }
      : { kind: "unknown", enc: "UNKNOWN", pass: [], familyWinner: null };
  }
  if (startsWith(b, [0xff, 0xfe])) {
    return isValidUtf16Body(b.subarray(2), true)
      ? { kind: "utf16le", enc: "UTF-16LE", pass: [], familyWinner: null }
      : { kind: "unknown", enc: "UNKNOWN", pass: [], familyWinner: null };
  }
  if (startsWith(b, [0xfe, 0xff])) {
    return isValidUtf16Body(b.subarray(2), false)
      ? { kind: "utf16be", enc: "UTF-16BE", pass: [], familyWinner: null }
      : { kind: "unknown", enc: "UNKNOWN", pass: [], familyWinner: null };
  }
  if (hasNul(b)) return { kind: "binary", enc: "BINARY", pass: [], familyWinner: null };
  if (isAscii(b)) return { kind: "ascii", enc: "UTF-8", pass: [], familyWinner: null };
  const pref = opts.sourceEncoding ? normEnc(opts.sourceEncoding) : null;
  if (isUtf8(b)) {
    if (opts.preferSourceOverUtf8 && pref && pref.toUpperCase() !== "UTF-8" && CANDIDATES.includes(pref) && roundTrips(b, pref)) {
      return { kind: "cjk", enc: pref, pass: [pref], familyWinner: null };
    }
    return { kind: "utf8", enc: "UTF-8", pass: [], familyWinner: null };
  }
  // Match src/encoding/classify.ts: when an explicit multi-byte sourceEncoding is declared and round-trips
  // losslessly, honor it directly instead of running cross-family heuristics on short comments.
  if (pref && pref.toUpperCase() !== "UTF-8" && candidates.includes(pref) && roundTrips(b, pref)) {
    return { kind: "cjk", enc: pref, pass: [pref], familyWinner: null };
  }
  const pass = candidates.filter((e) => e.toUpperCase() !== "UTF-8" && roundTrips(b, e));
  if (pass.length === 0) return { kind: "unknown", enc: "UNKNOWN", pass: [], familyWinner: null };
  const { enc, familyWinner } = pickBestCandidate(b, pass);
  return { kind: "cjk", enc: normEnc(enc), pass, familyWinner };
}

export function detectEolCore(buf, kind = "") {
  if (kind === "utf16le" || kind === "utf16be") {
    const start = buf.length >= 2 && ((kind === "utf16le" && buf[0] === 0xff && buf[1] === 0xfe) || (kind === "utf16be" && buf[0] === 0xfe && buf[1] === 0xff)) ? 2 : 0;
    const end = buf.length - ((buf.length - start) & 1);
    if (end <= start) return "NONE";
    let text;
    if (kind === "utf16le") text = buf.toString("utf16le", start, end);
    else {
      const copy = Buffer.from(buf.subarray(start, end));
      copy.swap16();
      text = copy.toString("utf16le");
    }
    let hasCrlf = false, hasLf = false;
    for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) {
      if (p > 0 && text.charCodeAt(p - 1) === 13) hasCrlf = true;
      else hasLf = true;
      if (hasCrlf && hasLf) return "MIXED";
    }
    return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
  }
  let hasCrlf = false, hasLf = false;
  for (let p = buf.indexOf(0x0a); p !== -1; p = buf.indexOf(0x0a, p + 1)) {
    if (p > 0 && buf[p - 1] === 0x0d) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

export function detectProjectHintsCore(dir) {
  const found = [];
  const check = (name, fn) => {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) return;
    try {
      const res = fn(fs.readFileSync(p, "utf8"));
      if (res) found.push(`${name}: ${res}`);
    } catch { /* ignore */ }
  };
  check(".editorconfig", (s) => [(/^\s*charset\s*=\s*([^\s#;]+)/im.exec(s)?.[0] ?? "").trim(), (/^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(s)?.[0] ?? "").trim()].filter(Boolean).join(", "));
  check(".gitattributes", (s) => [/working-tree-encoding=[^\s#]+/i.exec(s)?.[0], /\beol=(?:crlf|lf)\b/i.exec(s)?.[0]].filter(Boolean).join(", "));
  check("pom.xml", (s) => /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(s)?.[1] ?? "");
  check("CMakeLists.txt", (s) => /(?:\/source-charset:|-finput-charset=)[A-Za-z0-9._-]+/i.exec(s)?.[0] ?? "");
  return found;
}
