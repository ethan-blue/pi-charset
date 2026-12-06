// Sparse line index (`SourceLines`) & outline performance + correctness invariants:
// - exact span parity across LF/CRLF, empty lines, surrogate pairs, lone \r, EOF variants, and checkpoint boundaries (255/256/257/512)
// - proves O(N) linear scanCount for forward, reverse, and O(1) for repeated lookups (preventing 15x regression)
// - verifies 300-function multiline C outline accuracy across checkpoints
import { describe, expect, it } from "vitest";
import { SourceLines } from "../src/edit/hashline";
import { buildFileOutline } from "../src/read-view";

function referenceSpans(text: string): Array<{ line: number; start: number; bodyEnd: number; fullEnd: number; hasEol: boolean }> {
  const out: Array<{ line: number; start: number; bodyEnd: number; fullEnd: number; hasEol: boolean }> = [];
  let pos = 0;
  let line = 1;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const hasEol = nl !== -1;
    const fullEnd = hasEol ? nl + 1 : text.length;
    let bodyEnd = hasEol ? nl : text.length;
    if (hasEol && bodyEnd > pos && text.charCodeAt(bodyEnd - 1) === 13) bodyEnd--;
    out.push({ line, start: pos, bodyEnd, fullEnd, hasEol });
    pos = fullEnd;
    line++;
  }
  return out;
}

describe("Bidirectional SourceLines correctness, scan complexity, and multiline C outline", () => {
  it("matches exact reference spans for forward, reverse, repeated, and deterministic random access across edge cases & checkpoints", () => {
    const cases: string[] = [
      "single",
      "single\n",
      "single\r\n",
      "\n\n\n",
      "\r\n\r\n\r\n",
      "a\rwith-lone-cr\nb\r\n𠮷🎉\nc",
      Array.from({ length: 255 }, (_, i) => `L${i}`).join("\n"),
      Array.from({ length: 256 }, (_, i) => `L${i}`).join("\r\n") + "\r\n",
      Array.from({ length: 257 }, (_, i) => `L${i}`).join("\n"),
      Array.from({ length: 600 }, (_, i) => (i % 7 === 0 ? "" : `line_${i}_中文_𠮷`)).join("\r\n"),
    ];

    for (const src of cases) {
      const ref = referenceSpans(src);
      const sl = new SourceLines(src);
      expect(sl.length).toBe(ref.length);

      // Forward sweep
      for (let i = 0; i < ref.length; i++) {
        expect(sl.at(i)).toEqual(ref[i]);
      }
      // Reverse sweep
      for (let i = ref.length - 1; i >= 0; i--) {
        expect(sl.at(i)).toEqual(ref[i]);
      }
      // Repeated hits on checkpoint boundaries and EOF
      for (const idx of [0, Math.min(255, ref.length - 1), Math.min(256, ref.length - 1), ref.length - 1]) {
        expect(sl.at(idx)).toEqual(ref[idx]);
        expect(sl.at(idx)).toEqual(ref[idx]);
      }
      // Deterministic pseudo-random access
      let seed = 1337;
      for (let k = 0; k < Math.min(200, ref.length * 2); k++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const idx = seed % ref.length;
        expect(sl.at(idx)).toEqual(ref[idx]);
      }
    }
  });

  it("guarantees O(N) newline scans for forward/reverse sweeps and O(1) scans for repeated lookups on 2000-line files", () => {
    const n = 2000;
    const src = Array.from({ length: n }, (_, i) => `int val_${i} = ${i};`).join("\r\n") + "\r\n";

    const fwd = new SourceLines(src);
    for (let i = 0; i < n; i++) fwd.at(i);
    expect(fwd.scanCount).toBeLessThanOrEqual(n + 2);

    const rev = new SourceLines(src);
    for (let i = n - 1; i >= 0; i--) rev.at(i);
    expect(rev.scanCount).toBeLessThanOrEqual(n + 2);

    const rep = new SourceLines(src);
    rep.at(1535); // worst-case pre-fix index (255 mod 256)
    const afterFirst = rep.scanCount;
    for (let k = 0; k < 5000; k++) rep.at(1535);
    expect(rep.scanCount).toBe(afterFirst); // 0 extra scans for 5000 repeated hits!
  });

  it("extracts all 300 multiline C functions cleanly across checkpoint boundaries", () => {
    const blocks: string[] = [];
    for (let i = 0; i < 300; i++) {
      blocks.push(
        `static int\nfunc_${i}(\n    int arg_a,\n    int arg_b\n)\n{\n    return arg_a + arg_b + ${i};\n}\n`,
      );
    }
    const cSrc = blocks.join("\r\n");
    const outline = buildFileOutline(cSrc, "motor_driver.c", { limit: 250 });
    expect(outline.symbols).toBe(300);
    expect(outline.text).toContain("func_0(");
    expect(outline.text).toContain("func_249(");
    expect(outline.text).toContain("50 more symbols omitted");
  });
});
