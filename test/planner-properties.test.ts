import { describe, expect, it } from "vitest";
import { SourceLines } from "../src/edit/hashline";
import { planHunks } from "../src/edit/patch";
import { EditError } from "../src/edit/diagnostics";
import { dominantLineEndingStyle } from "../src/encoding/line-endings";

describe("sparse line boundaries", () => {
  it("recovers exact spans across checkpoints in arbitrary lookup order", () => {
    const tokens = ["", "plain", "漢𠮷", "a\u2028b", "\r", "\t"];
    for (const eol of ["\n", "\r\n"]) {
      for (const size of [0, 1, 255, 256, 257, 511, 512, 513]) {
        for (const trailing of [false, true]) {
          const rows = Array.from({ length: size }, (_, i) => tokens[i % tokens.length]);
          const text = rows.join(eol) + (trailing && size ? eol : "");
          const expected = [...text.matchAll(/[^\n]*\n|[^\n]+$/g)];
          const index = new SourceLines(text);
          expect(index.length).toBe(expected.length);
          for (let i = expected.length - 1; i >= 0; i--) {
            const m = expected[i];
            const body = m[0].replace(/\r?\n$/, "");
            expect(index.at(i)).toEqual({ line: i + 1, start: m.index, bodyEnd: m.index! + body.length,
              fullEnd: m.index! + m[0].length, hasEol: m[0].endsWith("\n") });
            expect(index.body(i)).toBe(body);
          }
        }
      }
    }
  });

  it("uses only complete UTF-16 units when counting dominant EOL", () => {
    for (const text of ["", "Ċ", "Ċ\r\n", "\r\n\n\n", "\n\r\n\r\n", "𠮷\n"]) {
      for (const encoding of ["UTF-16LE", "UTF-16BE"]) {
        const le = Buffer.from(text, "utf16le");
        const body = encoding === "UTF-16LE" ? le : le.swap16();
        for (const tail of [0, 10, 13, 255]) {
          expect(dominantLineEndingStyle(Buffer.concat([body, Buffer.from([tail])]), encoding))
            .toBe(dominantLineEndingStyle(text));
        }
      }
    }
  });
});

function words(max: number): string[][] {
  const out: string[][] = [];
  for (let n = 1; n <= max; n++) {
    for (let mask = 0; mask < 2 ** n; mask++) {
      out.push(Array.from({ length: n }, (_, i) => (mask >> i) & 1 ? "a" : "b"));
    }
  }
  return out;
}

it("agrees with enumerating every eligible hunk position, including overlaps and header ties", () => {
  for (const rows of words(5)) {
    for (const oldLines of words(3)) {
      const matches = rows.map((_, i) => i).filter(i => oldLines.every((v, k) => rows[i + k] === v));
      for (const options of [{}, { header: "a" }, { oldStart: 2 }, { atEndOfFile: true }]) {
        const hunk = { oldLines, newLines: ["done"], oldNoNewlineAtEof: false, newNoNewlineAtEof: false,
          atEndOfFile: false, ...options };
        let eligible = matches;
        if (hunk.atEndOfFile) eligible = matches.filter(i => i + oldLines.length === rows.length);
        else if (options.oldStart && matches.includes(options.oldStart - 1)) eligible = [options.oldStart - 1];
        else if (options.header && matches.length > 1 && rows.filter(v => v.includes(options.header!)).length === 1) {
          const header = rows.indexOf(options.header);
          const later = matches.filter(i => i >= header);
          if (matches.includes(header + 1)) eligible = [header + 1];
          else if (later.length === 1) eligible = later;
        }
        const eol = rows.length % 2 ? "\n" : "\r\n";
        const before = rows.join(eol);
        if (eligible.length === 1) {
          const expected = [...rows];
          expected.splice(eligible[0], oldLines.length, "done");
          expect(planHunks(before, [hunk]).after).toBe(expected.join(eol));
        } else {
          expect(() => planHunks(before, [hunk])).toThrowError(expect.objectContaining<Partial<EditError>>({
            code: eligible.length ? "AMBIGUOUS_MATCH" : "NOT_FOUND",
          }));
        }
      }
    }
  }
});
