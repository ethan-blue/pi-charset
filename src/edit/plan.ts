import { detectLineEndingKindFromText } from "../encoding/line-endings";
import { isWellFormed } from "../encoding/converter";
import { EditError, lineAt, suggestLines } from "./diagnostics";

export interface EditReplacement { readonly oldText: string; readonly newText: string }
export interface EditRange { readonly index: number; readonly start: number; readonly end: number; readonly text: string }
export interface PlannedText {
  readonly before: string;
  readonly after: string;
  readonly ranges: readonly EditRange[];
  readonly changed: boolean;
}

export const hasBareCR = (text: string): boolean => {
  for (let p = text.indexOf("\r"); p !== -1; p = text.indexOf("\r", p + 1)) {
    if (text.charCodeAt(p + 1) !== 10) return true;
  }
  return false;
};
const toLF = (text: string) => text.replace(/\r\n/g, "\n");

export function assertUniformSource(before: string): "CRLF" | "LF" | "NONE" {
  const kind = detectLineEndingKindFromText(before);
  if (kind === "MIXED" || (kind !== "LF" && hasBareCR(before)) || (kind === "LF" && before.includes("\r"))) {
    throw new EditError("UNSUPPORTED_FILE", "Mixed line endings or bare CR cannot be edited losslessly (混合换行).");
  }
  return kind;
}

export function assertValidText(value: unknown, label: string, requireNonEmpty = false): asserts value is string {
  if (typeof value !== "string" || (requireNonEmpty && !value) || !isWellFormed(value) || hasBareCR(value)) {
    throw new EditError("INVALID_INPUT", `${label} must be a ${requireNonEmpty ? "nonempty " : ""}well-formed string without bare CR.`);
  }
}

export function assertNoMixedResult(after: string, sourceKind: "CRLF" | "LF" | "NONE", label = "Replacement"): void {
  if (sourceKind === "NONE" && detectLineEndingKindFromText(after) === "MIXED") {
    throw new EditError("INVALID_INPUT", `${label} would introduce mixed line endings.`);
  }
}

export function normalizeReplacementEol(text: string, sourceKind: "CRLF" | "LF" | "NONE"): string {
  const lf = toLF(text);
  return sourceKind === "CRLF" ? lf.replace(/\n/g, "\r\n") : sourceKind === "LF" ? lf : text;
}

export function planEdits(before: string, edits: readonly EditReplacement[]): PlannedText {
  const kind = assertUniformSource(before);
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new EditError("INVALID_INPUT", "edits must contain at least one replacement.");
  }

  const ranges = edits.map((edit, index): EditRange => {
    assertValidText(edit?.oldText, `edits[${index}].oldText`, true);
    assertValidText(edit?.newText, `edits[${index}].newText`);
    // Uniform line endings allow reversible request normalization without rewriting source text.
    const oldLF = toLF(edit.oldText);
    const target = kind === "CRLF" ? oldLF.replace(/\n/g, "\r\n") : oldLF;
    const start = before.indexOf(target);
    if (start === -1) {
      throw new EditError("NOT_FOUND", `Could not exactly locate edits[${index}]. Re-read and supply the exact text.` +
        suggestLines(before, edit.oldText));
    }
    const next = before.indexOf(target, start + 1);
    if (next !== -1) {
      throw new EditError("AMBIGUOUS_MATCH",
        `edits[${index}] is not unique: lines ${lineAt(before, start)} and ${lineAt(before, next)}, offsets ${start} and ${next}. Add unique context.`);
    }
    const end = start + target.length;
    if ((before[start] === "\n" && before[start - 1] === "\r") ||
      (before[end] === "\n" && before[end - 1] === "\r")) {
      throw new EditError("INVALID_INPUT", `edits[${index}] splits a CRLF sequence.`);
    }
    const newLF = toLF(edit.newText);
    const text = kind === "CRLF" ? newLF.replace(/\n/g, "\r\n") : kind === "LF" ? newLF : edit.newText;
    return { index, start, end, text };
  }).sort((a, b) => a.start - b.start || a.index - b.index);
  const parts: string[] = [];
  let pos = 0;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i];
    if (range.start < pos) {
      throw new EditError("OVERLAPPING_EDITS", `edits[${ranges[i - 1].index}] and edits[${range.index}] overlap in the original file.`);
    }
    parts.push(before.slice(pos, range.start), range.text);
    pos = range.end;
  }
  parts.push(before.slice(pos));
  const after = parts.join("");
  assertNoMixedResult(after, kind);
  return { before, after, ranges, changed: after !== before };
}

/** Plan a Whole-File replacement while preserving uniform CRLF/LF line endings and no-op detection. */
export function planWholeFile(before: string, content: string): PlannedText {
  const kind = assertUniformSource(before);
  assertValidText(content, "wholeFile");
  const after = normalizeReplacementEol(content, kind);
  assertNoMixedResult(after, kind);
  const changed = after !== before;
  return {
    before,
    after,
    ranges: changed ? [{ index: 0, start: 0, end: before.length, text: after }] : [],
    changed,
  };
}
