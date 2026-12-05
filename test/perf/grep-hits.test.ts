import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { findRg, searchFiles } from "../../src/grep";
import { clearClassifyCache } from "../../src/encoding/classify";

// Opt-in timing probe: CHARSET_HITS_TIMINGS=<json path>. Without it, a small regression runs.
// Workloads target the per-hit file access path: many hits across many GBK files (literal
// verification and GB18030 family trust) and one hit deep inside a large GBK file.
const out = process.env.CHARSET_HITS_TIMINGS;
const big = !!out;
const FILES = big ? 60 : 6;
const LINES = big ? 4000 : 400;
const BIG_LINES = big ? 120_000 : 2_000;
const REPEATS = big ? 7 : 1;

let state = 0;
const rnd = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
const comments = ["初始化外设时钟", "读取编码器计数值", "更新PID输出", "检查限位开关", "发送串口数据帧", "清除中断标志位"];
const body = (lines: number, hits: number[], marker = "NEEDLE_TOKEN") => {
  const rows: string[] = [];
  for (let i = 1; i <= lines; i++) {
    if (hits.includes(i)) rows.push(`    /* 命中处理 ${marker} */ if (status == ${marker}) return -${i};`);
    else rows.push(`    value_${i} = compute_${rnd() % 97}(input, ${rnd() % 1000}); // ${comments[rnd() % comments.length]}`);
  }
  return rows.join("\r\n") + "\r\n";
};

let root: string;
let dirMany: string;
let dirAscii: string;
let bigFile: string;
const expectedHits = FILES * 2;

beforeAll(() => {
  root = join(tmpdir(), `charset-hits-${process.pid}`);
  dirMany = join(root, "many");
  mkdirSync(dirMany, { recursive: true });
  for (let f = 0; f < FILES; f++) {
    const lines = LINES + (f % 7) * 50;
    const hits = [Math.floor(lines * 0.3), Math.floor(lines * 0.8)];
    writeFileSync(join(dirMany, `module_${String(f).padStart(3, "0")}.c`), iconv.encode(body(lines, hits), "GBK"));
  }
  // Same GBK tree, but every hit line is pure ASCII: the identifier-search case.
  dirAscii = join(root, "ascii-hits");
  mkdirSync(dirAscii, { recursive: true });
  for (let f = 0; f < FILES; f++) {
    const lines = LINES + (f % 7) * 50;
    const hits = [Math.floor(lines * 0.3), Math.floor(lines * 0.8)];
    const rows: string[] = [];
    for (let i = 1; i <= lines; i++) rows.push(hits.includes(i) ? `    int NEEDLE_TOKEN_${i} = 1;` : `    value_${i} = compute_${rnd() % 97}(input, ${rnd() % 1000}); // ${comments[rnd() % comments.length]}`);
    writeFileSync(join(dirAscii, `module_${String(f).padStart(3, "0")}.c`), iconv.encode(rows.join("\r\n") + "\r\n", "GBK"));
  }
  bigFile = join(root, "big_log.c");
  writeFileSync(bigFile, iconv.encode(body(BIG_LINES, [BIG_LINES - 10]), "GBK"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const median = (v: number[]) => v.slice().sort((a, b) => a - b)[Math.floor(v.length / 2)];
// cold=true clears the classifier cache before every sample: the first search over a tree in a session.
const timeIt = async (label: string, run: () => Promise<unknown>, cold = false) => {
  const samples: number[] = [];
  let result: unknown;
  for (let i = 0; i < REPEATS; i++) {
    if (cold) clearClassifyCache();
    const t0 = performance.now();
    result = await run();
    samples.push(performance.now() - t0);
  }
  return { label, first: +samples[0].toFixed(2), median: +median(samples.slice(1)).toFixed(2), samples: samples.map((s) => +s.toFixed(2)), result };
};

describe.skipIf(!findRg())("per-hit file access workloads", () => {
  it("returns verified hits from GBK files with correct text and line numbers", { timeout: big ? 180_000 : 20_000 }, async () => {
    const literal = await searchFiles(dirMany, { pattern: "NEEDLE_TOKEN", literal: true, limit: 1000 });
    const lines = literal!.text.split("\n");
    expect(lines.length).toBe(expectedHits);
    expect(lines.every((l) => /^module_\d{3}\.c:\d+: +\/\* 命中处理 NEEDLE_TOKEN \*\/ if \(status == NEEDLE_TOKEN\)/.test(l))).toBe(true);
    const regex = await searchFiles(dirMany, { pattern: "\\p{Han}+ NEEDLE_TOKEN", limit: 1000 });
    expect(regex!.text.split("\n").length).toBe(expectedHits);
    expect(regex!.text).toContain("/* 命中处理 NEEDLE_TOKEN */ if (status == NEEDLE_TOKEN)");
    const ctx = await searchFiles(dirMany, { pattern: "NEEDLE_TOKEN", literal: true, limit: 3, context: 2 });
    const ctxLines = ctx!.text.split("\n");
    // Three blocks of five lines, then a blank line and the limit notice.
    expect(ctxLines.length).toBe(3 * 5 + 2);
    expect(ctxLines.slice(0, 15).every((l, i) => (i % 5 === 2) === /^module_\d{3}\.c:\d+: /.test(l))).toBe(true);
    expect(ctxLines.at(-1)).toMatch(/^\[3 matches limit reached/);
    const asciiHits = await searchFiles(dirAscii, { pattern: "NEEDLE_TOKEN", literal: true, limit: 1000 });
    expect(asciiHits!.text.split("\n").length).toBe(expectedHits);
    expect(asciiHits!.text).toContain(`int NEEDLE_TOKEN_${Math.floor(LINES * 0.3)} = 1;`);
    expect(asciiHits!.text).not.toContain("\uFFFD");
    const deep = await searchFiles(bigFile, { pattern: "NEEDLE_TOKEN", literal: true, context: 5 });
    expect(deep!.text.split("\n").length).toBe(11);
    expect(deep!.text).toMatch(new RegExp(`^big_log\\.c:${BIG_LINES - 10}: +/\\* 命中处理 NEEDLE_TOKEN \\*/ if`, "m"));
    if (out) {
      const timings = {
        platform: process.platform, node: process.version, files: FILES, linesPerFile: LINES, bigLines: BIG_LINES,
        runs: [
          await timeIt("many-files literal context=0 (verification path, warm classifier)", () => searchFiles(dirMany, { pattern: "NEEDLE_TOKEN", literal: true })),
          await timeIt("many-files literal context=3", () => searchFiles(dirMany, { pattern: "NEEDLE_TOKEN", literal: true, context: 3 })),
          await timeIt("many-files regex context=0 (GB18030 family trust, warm classifier)", () => searchFiles(dirMany, { pattern: "\\p{Han}+ NEEDLE_TOKEN" })),
          await timeIt("many-files regex context=3", () => searchFiles(dirMany, { pattern: "\\p{Han}+ NEEDLE_TOKEN", context: 3 })),
          await timeIt(`one deep hit in ${(BIG_LINES / 1000).toFixed(0)}k-line GBK file context=5 (cold classifier)`, () => searchFiles(bigFile, { pattern: "NEEDLE_TOKEN", literal: true, context: 5 }), true),
          await timeIt("many-files literal context=0, cold classifier", () => searchFiles(dirMany, { pattern: "NEEDLE_TOKEN", literal: true }), true),
          await timeIt("many-files regex context=3, cold classifier", () => searchFiles(dirMany, { pattern: "\\p{Han}+ NEEDLE_TOKEN", context: 3 }), true),
          await timeIt("identifier search, ASCII hit lines in 60 GBK files, cold classifier", () => searchFiles(dirAscii, { pattern: "NEEDLE_TOKEN", literal: true }), true),
          await timeIt("identifier search, ASCII hit lines, context=3, cold classifier", () => searchFiles(dirAscii, { pattern: "NEEDLE_TOKEN", literal: true, context: 3 }), true),
        ],
      };
      writeFileSync(out!, JSON.stringify(timings, null, 1));
    }
  });
});
