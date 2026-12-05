import iconv from "iconv-lite";

export type LineEndingStyle = "CRLF" | "LF";

/** Line-ending classification: MIXED indicates both CRLF and LF are present; NONE indicates no newline characters. */
export type LineEndingKind = "CRLF" | "LF" | "MIXED" | "NONE";

/** Detect line-ending kind from decoded text string directly using SIMD-accelerated indexOf with early MIXED exit. */
export function detectLineEndingKindFromText(text: string): LineEndingKind {
  let hasCrlf = false;
  let hasLf = false;
  for (let p = text.indexOf("\n"); p !== -1; p = text.indexOf("\n", p + 1)) {
    if (p > 0 && text.charCodeAt(p - 1) === 13) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

/**
 * Detect line ending kind from buffer or text.
 * When encoding is UTF-16LE/BE or the buffer contains UTF-16 BOM, text-level decoding is used
 * to avoid false newlines from codepoints with 0x0A or 0x0D bytes (e.g. U+010A, U+010D).
 */
export function detectLineEndingKind(input: Buffer | string, encoding?: string): LineEndingKind {
  if (typeof input === "string") return detectLineEndingKindFromText(input);
  if (encoding) {
    const upper = encoding.toUpperCase();
    if (upper === "UTF-16LE" || upper === "UTF-16BE" || upper.startsWith("UTF-16") || upper.startsWith("UTF-32")) {
      return detectLineEndingKindFromText(iconv.decode(input, encoding));
    }
  }
  if (input.length >= 2) {
    if (input[0] === 0xff && input[1] === 0xfe && !(input.length >= 4 && input[2] === 0 && input[3] === 0)) {
      return detectLineEndingKindFromText(iconv.decode(input, "UTF-16LE"));
    }
    if (input[0] === 0xfe && input[1] === 0xff) {
      return detectLineEndingKindFromText(iconv.decode(input, "UTF-16BE"));
    }
  }
  let hasCrlf = false;
  let hasLf = false;
  for (let p = input.indexOf(0x0a); p !== -1; p = input.indexOf(0x0a, p + 1)) {
    if (p > 0 && input[p - 1] === 0x0d) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

export function restoreLineEndings(text: string, style: LineEndingStyle): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (style === "CRLF") {
    return normalized.replace(/\n/g, "\r\n");
  }
  return normalized;
}
