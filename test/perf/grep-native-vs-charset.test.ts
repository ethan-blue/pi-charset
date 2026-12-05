import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGrepToolDefinition } from "@earendil-works/pi-coding-agent";
import iconv from "iconv-lite";
import { createEncodingGrepDefinition } from "../../src/grep";

// Side-by-side of Pi's native grep and the encoding-aware grep on the same trees, opt-in via
// CHARSET_NATIVE_VS=<json path>. Measures warm latency and checks what each tool actually returns for an
// ASCII identifier, a Chinese literal, a Han-class regex and a context query, on a UTF-8 tree and on the
// same tree transcoded to GBK. Nothing here asserts the native tool's behaviour; it is recorded, not judged.
const out = process.env.CHARSET_NATIVE_VS;
const big = !!out;
const FILES = big ? 200 : 20;
const LINES = big ? 600 : 120;

let state = 0;
const rnd = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0);
const comments = ["初始化外设时钟", "读取编码器计数值", "更新PID输出", "检查限位开关", "发送串口数据帧", "清除中断标志位"];
const body = (lines: number, hits: number[]) => Array.from({ length: lines }, (_, i) =>
  hits.includes(i) ? `    if (status == NEEDLE_TOKEN) return -${i}; // 命中处理` : `    value_${i} = compute_${rnd() % 97}(input, ${rnd() % 1000}); // ${comments[rnd() % comments.length]}`,
).join("\r\n") + "\r\n";

let root: string;
let utf8: string;
let gbk: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "charset-native-vs-"));
  utf8 = join(root, "utf8");
  gbk = join(root, "gbk");
  mkdirSync(utf8); mkdirSync(gbk);
  for (let f = 0; f < FILES; f++) {
    const text = body(LINES + (f % 7) * 50, [100, 300]);
    writeFileSync(join(utf8, `module_${String(f).padStart(3, "0")}.c`), Buffer.from(text, "utf8"));
    writeFileSync(join(gbk, `module_${String(f).padStart(3, "0")}.c`), iconv.encode(text, "GBK"));
  }
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

// The two definitions carry different details types; only execute() matters here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const run = (tool: any, input: Record<string, unknown>): Promise<{ content: { type: string; text?: string }[] }> =>
  tool.execute("x", input, undefined, undefined, undefined);
const summary = (text: string) => ({
  lines: text.split("\n").length,
  hits: (text.match(/:\d+: /g) ?? []).length,
  mojibake: (text.match(/\uFFFD/g) ?? []).length,
  chineseShown: text.includes("命中处理") || text.includes("初始化"),
  head: text.split("\n")[0]?.slice(0, 60),
});
const median = (v: number[]) => v.slice().sort((a, b) => a - b)[Math.floor(v.length / 2)];

describe.skipIf(!out)("native grep versus encoding-aware grep", () => {
  it("records latency and output for both tools on identical trees", { timeout: 180_000 }, async () => {
    const native = createGrepToolDefinition(root);
    const ours = createEncodingGrepDefinition(root);
    const queries: [string, Record<string, unknown>][] = [
      ["ASCII identifier, literal, limit 20", { pattern: "NEEDLE_TOKEN", literal: true, limit: 20 }],
      ["Chinese literal 初始化外设时钟, limit 20", { pattern: "初始化外设时钟", literal: true, limit: 20 }],
      ["Han-class regex \\p{Han}+ status, limit 20", { pattern: "\\p{Han}+ status", limit: 20 }],
      ["Chinese literal with context=1, limit 5", { pattern: "初始化外设时钟", literal: true, limit: 5, context: 1 }],
    ];
    const rows: Record<string, unknown>[] = [];
    for (const [treeName, dir] of [["utf8", utf8], ["gbk", gbk]] as const) {
      for (const [label, input] of queries) {
        for (const [toolName, tool] of [["native", native], ["charset", ours]] as const) {
          await run(tool, { ...input, path: dir }); // warm-up
          const samples: number[] = [];
          let result = "";
          for (let i = 0; i < 5; i++) {
            const t0 = performance.now();
            const r = await run(tool, { ...input, path: dir });
            samples.push(performance.now() - t0);
            result = r.content[0]?.text ?? "";
          }
          rows.push({ tree: treeName, query: label, tool: toolName, medianMs: +median(samples).toFixed(1), ...summary(result) });
        }
      }
    }
    // Our own tool must find and show every query correctly on both trees; the native numbers are only recorded.
    for (const row of rows.filter((r) => r.tool === "charset")) {
      expect(row.mojibake, JSON.stringify(row)).toBe(0);
      if (!/regex/.test(String(row.query))) expect(row.hits, JSON.stringify(row)).toBeGreaterThan(0);
      if (/Chinese/.test(String(row.query))) expect(row.chineseShown, JSON.stringify(row)).toBe(true);
    }
    writeFileSync(out!, JSON.stringify({ platform: process.platform, node: process.version, files: FILES, lines: LINES, rows }, null, 1));
  });
});
