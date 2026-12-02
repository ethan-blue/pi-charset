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

const bareCR = /\r(?!\n)/;
const toLF = (text: string) => text.replace(/\r\n/g, "\n");

export function planEdits(before: string, edits: readonly EditReplacement[]): PlannedText {
  const kind = detectLineEndingKindFromText(before);
  if (kind === "MIXED" || bareCR.test(before)) {
    throw new EditError("UNSUPPORTED_FILE", "Mixed line endings or bare CR cannot be edited losslessly (混合换行).");
  }
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new EditError("INVALID_INPUT", "edits must contain at least one replacement.");
  }

  const ranges = edits.map((edit, index): EditRange => {
    if (typeof edit?.oldText !== "string" || !edit.oldText || typeof edit?.newText !== "string"
      || !isWellFormed(edit.oldText) || !isWellFormed(edit.newText)
      || bareCR.test(edit.oldText) || bareCR.test(edit.newText)) {
      throw new EditError("INVALID_INPUT", `edits[${index}] requires nonempty well-formed oldText and well-formed newText without bare CR.`);
    }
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
  if (kind === "NONE" && detectLineEndingKindFromText(after) === "MIXED") {
    throw new EditError("INVALID_INPUT", "Replacement would introduce mixed line endings.");
  }
  return { before, after, ranges, changed: after !== before };
}
