import iconv from "iconv-lite";

export type LineEndingStyle = "CRLF" | "LF";

/** Line-ending classification: MIXED indicates both CRLF and LF are present; NONE indicates no newline characters. */
export type LineEndingKind = "CRLF" | "LF" | "MIXED" | "NONE";

/** Detect line-ending kind from decoded text string directly using SIMD-accelerated indexOf with early MIXED exit. */
export function detectLineEndingKindFromText(text: string): LineEndingKind {
  if (!text.includes("\r")) return text.includes("\n") ? "LF" : "NONE";
  let hasCrlf = false;
  let hasLf = false;
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) {
    if (p > 0 && text.charCodeAt(p - 1) === 13) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

/** C++-backed UTF-16LE/BE EOL scan: uses native V8 UTF-16 memcpy + SIMD indexOf("\n") instead of a JS byte loop. */
function detectUtf16LineEndingKind(buf: Buffer, littleEndian: boolean): LineEndingKind {
  let start = 0;
  if (buf.length >= 2) {
    if (littleEndian && buf[0] === 0xff && buf[1] === 0xfe) start = 2;
    else if (!littleEndian && buf[0] === 0xfe && buf[1] === 0xff) start = 2;
  }
  const end = buf.length - ((buf.length - start) & 1);
  if (end <= start) return "NONE";
  if (littleEndian) {
    return detectLineEndingKindFromText(buf.toString("utf16le", start, end));
  }
  const copy = Buffer.from(buf.subarray(start, end));
  copy.swap16();
  return detectLineEndingKindFromText(copy.toString("utf16le"));
}

/**
 * Detect line ending kind from buffer or text.
 * UTF-16LE/BE buffers scan aligned 16-bit code units directly (zero decode allocation) so codepoints like U+010A never trigger false newlines.
 */
export function detectLineEndingKind(input: Buffer | string, encoding?: string): LineEndingKind {
  if (typeof input === "string") return detectLineEndingKindFromText(input);
  if (encoding) {
    const upper = encoding.toUpperCase();
    if (upper === "UTF-16LE") return detectUtf16LineEndingKind(input, true);
    if (upper === "UTF-16BE") return detectUtf16LineEndingKind(input, false);
    if (upper.startsWith("UTF-16") || upper.startsWith("UTF-32")) {
      return detectLineEndingKindFromText(iconv.decode(input, encoding));
    }
  }
  if (input.length >= 2) {
    if (input[0] === 0xff && input[1] === 0xfe && !(input.length >= 4 && input[2] === 0 && input[3] === 0)) {
      return detectUtf16LineEndingKind(input, true);
    }
    if (input[0] === 0xfe && input[1] === 0xff) {
      return detectUtf16LineEndingKind(input, false);
    }
  }
  if (!input.includes(0x0d)) return input.includes(0x0a) ? "LF" : "NONE";
  let hasCrlf = false;
  let hasLf = false;
  for (let p = input.indexOf(0x0a); p !== -1; p = input.indexOf(0x0a, p + 1)) {
    if (p > 0 && input[p - 1] === 0x0d) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

/** Count CRLF vs LF occurrences and return the majority line-ending style (tie breaks to LF on POSIX, CRLF on Windows). */
export function dominantLineEndingStyle(input: Buffer | string, encoding?: string): LineEndingStyle {
  let crlf = 0;
  let lf = 0;
  if (typeof input === "string") {
    for (let p = input.indexOf("\n"); p !== -1; p = input.indexOf("\n", p + 1)) {
      if (p > 0 && input.charCodeAt(p - 1) === 13) crlf++;
      else lf++;
    }
  } else {
    const upper = encoding?.toUpperCase() ?? "";
    const isUtf16Le = upper === "UTF-16LE" || (input.length >= 2 && input[0] === 0xff && input[1] === 0xfe && !(input.length >= 4 && input[2] === 0 && input[3] === 0));
    const isUtf16Be = upper === "UTF-16BE" || (input.length >= 2 && input[0] === 0xfe && input[1] === 0xff);
    if (isUtf16Le || isUtf16Be) {
      const text = isUtf16Le ? input.toString("utf16le") : Buffer.from(input.subarray(0, input.length - (input.length % 2))).swap16().toString("utf16le");
      return dominantLineEndingStyle(text);
    }
    for (let p = input.indexOf(0x0a); p !== -1; p = input.indexOf(0x0a, p + 1)) {
      if (p > 0 && input[p - 1] === 0x0d) crlf++;
      else lf++;
    }
  }
  if (crlf === lf) return process.platform === "win32" ? "CRLF" : "LF";
  return crlf > lf ? "CRLF" : "LF";
}

export function restoreLineEndings(text: string, style: LineEndingStyle): string {
  if (style === "LF") {
    return text.indexOf("\r\n") === -1 ? text : text.replace(/\r+\n/g, "\n");
  }
  // Fast no-op check for CRLF: skip both regex passes when every \n is already preceded by \r.
  let needsRewrite = false;
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) {
    if (p === 0 || text.charCodeAt(p - 1) !== 13) {
      needsRewrite = true;
      break;
    }
  }
  if (!needsRewrite) return text;
  return text.replace(/\r\n/g, "\n").replace(/\n/g, "\r\n");
}
