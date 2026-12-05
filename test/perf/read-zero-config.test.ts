import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createReadScope, makeReadOperations } from "../../src/operations";
import { createCharsetEditDefinition } from "../../src/edit/tool";
import { clearConfigCache } from "../../src/config";
import { clearClassifyCache } from "../../src/encoding/classify";
import { clearReadBaselines } from "../../src/operations";

// Opt-in timing probe for the zero-config read path: CHARSET_READ_TIMINGS=<json path>. Without it, a small
// regression runs. Workloads: a legacy file read on its own, an ASCII file read inside a directory with 16
// GBK siblings (the inference cost), the same read again (directory cache), and a one-edit round trip.
const out = process.env.CHARSET_READ_TIMINGS;
const big = !!out;
const SIBLINGS = big ? 16 : 3;
const LINES = big ? 1200 : 200;
const BIG_LINES = big ? 5600 : 600;
const REPEATS = big ? 7 : 1;

const zh = "    value_%d = compute(input, %d); // 初始化外设时钟读取编码器计数值\r\n";
const en = "    value_%d = compute(input, %d); // init peripheral clock and read encoder\r\n";
const body = (tpl: string, n: number) => Array.from({ length: n }, (_, i) => tpl.replace("%d", String(i)).replace("%d", String(i * 7))).join("");

let root: string;
let dir: string;
let legacyFile: string;
let asciiFile: string;
let legacyBytes: Buffer;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "charset-read-perf-"));
  dir = join(root, "gbk");
  mkdirSync(dir, { recursive: true });
  for (let i = 0; i < SIBLINGS; i++) writeFileSync(join(dir, `sibling_${i}.c`), iconv.encode(body(zh, LINES), "GBK"));
  legacyBytes = iconv.encode(body(zh, BIG_LINES), "GBK");
  legacyFile = join(dir, "legacy_big.c");
  asciiFile = join(dir, "ascii.c");
  writeFileSync(asciiFile, body(en, LINES));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const cold = () => { clearConfigCache(); clearClassifyCache(); clearReadBaselines(); };
const median = (v: number[]) => v.slice().sort((a, b) => a - b)[Math.floor(v.length / 2)];

describe("zero-config read path", () => {
  it("reads legacy and ASCII files correctly and optionally records timings", { timeout: big ? 180_000 : 20_000 }, async () => {
    const ops = makeReadOperations(() => {}, () => {});
    writeFileSync(legacyFile, legacyBytes);
    const text = (await ops.readFile(legacyFile)).toString("utf8");
    expect(text).toContain("初始化外设时钟");
    expect((await ops.readFile(asciiFile)).toString("utf8")).toContain("init peripheral clock");
    if (!out) return;

    const timed = async (label: string, run: () => Promise<unknown>, reset: () => void = () => {}) => {
      const samples: number[] = [];
      let first = 0;
      for (let i = 0; i < REPEATS; i++) {
        reset();
        const t0 = performance.now();
        await run();
        const elapsed = performance.now() - t0;
        if (i === 0) first = elapsed; else samples.push(elapsed);
      }
      return { label, first: +first.toFixed(2), median: +median(samples).toFixed(2), samples: samples.map((s) => +s.toFixed(2)) };
    };
    const oldText = `    value_100 = compute(input, 700); // 初始化外设时钟读取编码器计数值`;
    const runs = [
      await timed(`read legacy GBK file (${(legacyBytes.length / 1024).toFixed(0)} KB), cold caches`, () => ops.readFile(legacyFile), cold),
      await timed(`read ASCII file with ${SIBLINGS} GBK siblings, cold caches`, () => ops.readFile(asciiFile), cold),
      await timed(`read ASCII file again, warm directory cache`, () => ops.readFile(asciiFile)),
      await timed("read + one edit on the legacy file, cold caches", async () => {
        const scope = createReadScope();
        const reader = makeReadOperations((k, h) => scope.baselines.set(k, h), () => {});
        const tool = createCharsetEditDefinition(dir, scope);
        await reader.readFile(legacyFile);
        await tool.execute("edit", { path: legacyFile, edits: [{ oldText, newText: oldText.replace("700", "701") }] }, undefined, undefined, { cwd: dir } as never);
        if (!readFileSync(legacyFile).includes(Buffer.from("input, 701"))) throw new Error("edit did not land");
      }, () => { cold(); writeFileSync(legacyFile, legacyBytes); }),
    ];
    writeFileSync(out!, JSON.stringify({ platform: process.platform, node: process.version, siblings: SIBLINGS, lines: LINES, bigLines: BIG_LINES, legacyBytes: legacyBytes.length, runs }, null, 1));
  });
});
