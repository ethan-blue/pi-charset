export type EditErrorCode =
  | "INVALID_INPUT" | "NOT_FOUND" | "AMBIGUOUS_MATCH" | "OVERLAPPING_EDITS" | "HASH_MISMATCH"
  | "UNSUPPORTED_FILE" | "UNENCODABLE" | "AMBIGUOUS_ENCODING" | "STALE_READ" | "STALE_PLAN"
  | "CANCELLED" | "TEMP_WRITE_FAILED" | "VERIFY_FAILED" | "COMMIT_UNKNOWN";

export class EditError extends Error {
  readonly code: EditErrorCode;
  readonly commitState: "not_applied" | "unknown";
  constructor(code: EditErrorCode, message: string, commitState: "not_applied" | "unknown" = "not_applied") {
    super(`[${code}; ${commitState}] ${message}`);
    this.code = code;
    this.commitState = commitState;
    this.name = "EditError";
  }
}

export function lineAt(text: string, offset: number): number {
  let count = 1;
  for (let i = 0; i < offset; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
}

/** Hints are actual source lines, never replacement candidates selected by the tool. */
export function suggestLines(text: string, oldText: string): string {
  const first = oldText.split(/\r?\n/).find((line) => line.trim())?.trim().slice(0, 120);
  if (!first) return "";
  const tokens = first.match(/[\p{L}\p{N}_]+/gu)?.filter((t) => t.length >= 2).slice(0, 8) ?? [];
  const hints: { score: number; line: number; content: string }[] = [];
  let start = 0;
  let line = 1;
  while (start < text.length) {
    const next = text.indexOf("\n", start);
    const raw = text.slice(start, next < 0 ? text.length : next);
    const trimmed = raw.trim();
    const score = trimmed.includes(first) ? 100 : tokens.reduce((sum, token) => sum + Number(trimmed.includes(token)), 0);
    if (score && (hints.length < 3 || score > hints[2].score)) {
      // JSON can use six bytes per code unit. Three 200-unit prefixes fit within 4 KiB.
      hints.push({ score, line, content: raw.replace(/\r$/, "").slice(0, 200) });
      hints.sort((a, b) => b.score - a.score || a.line - b.line);
      if (hints.length > 3) hints.pop();
    }
    if (next < 0) break;
    start = next + 1;
    line++;
  }
  return hints.length ? "\nSource lines:\n" +
    hints.map((hint) => `L${hint.line}: ${JSON.stringify(hint.content)}`).join("\n") : "";
}
