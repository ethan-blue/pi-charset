import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import iconv from "iconv-lite";
import { VERSION } from "@earendil-works/pi-coding-agent";
import register from "../../src/index";

type Edit = { oldText: string; newText: string };
type Execute = (id: string, input: { path: string; edits: Edit[] }) => Promise<unknown>;
const quantile = (values: number[], q: number) => [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1];

describe.skipIf(!process.env.CHARSET_BENCH_OUT)("repeatable end-to-end edit benchmark", () => {
  // CHARSET_BENCH_SIZES (KiB, comma-separated) and CHARSET_BENCH_EDITS override the default grid; a 10 MiB
  // size is a stress diagnostic only and is not part of the acceptance budget.
  const sizesKiB = (process.env.CHARSET_BENCH_SIZES ?? "10,100,1024").split(",").map(Number);
  const editCounts = (process.env.CHARSET_BENCH_EDITS ?? "1,5,20").split(",").map(Number);
  it("records both exact inputs and observed timing samples", { timeout: Number(process.env.CHARSET_BENCH_TIMEOUT_MS || 180_000) }, async () => {
    const root = mkdtempSync(join(tmpdir(), "pi-edit-bench-"));
    const project = process.cwd();
    process.chdir(root);
    try {
      let execute: Execute | undefined;
      register({
        registerTool(tool: { name: string; execute: Execute }) {
          if (tool.name === "edit") execute = tool.execute;
        },
        registerCommand() {}, on() {},
      } as never);
      if (!execute) throw new Error("edit was not registered");
      const rows = [];
      for (const [encoding, bom] of [["UTF-8", ""], ["GBK", ""], ["GB18030", ""], ["UTF-16LE", "fffe"]]) {
        for (const targetBytes of sizesKiB.map((kib) => kib * 1024)) {
          const lines: string[] = [];
          const head = encoding === "GB18030" ? "控制模块𠀀" : "控制模块";
          const unitSize = iconv.encode(`int timer_000000 = 1; /* ${head} */\r\n`, encoding).length;
          for (let i = 0; i < Math.ceil(targetBytes / unitSize); i++) {
            lines.push(`int timer_${String(i).padStart(6, "0")} = 1; /* ${head} */\r\n`);
          }
          const source = lines.join("");
          const encode = (input: string) => Buffer.concat([Buffer.from(bom, "hex"), iconv.encode(input, encoding)]);
          const original = encode(source);
          for (const count of editCounts) {
            const key = `${encoding}:${targetBytes / 1024}:${count}`;
            if (process.env.CHARSET_BENCH_FILTER && !new RegExp(process.env.CHARSET_BENCH_FILTER).test(key)) continue;
            const chosen = new Set<number>(Array.from({ length: count }, (_, i) => Math.floor((i + 1) * lines.length / (count + 1))));
            const edits = [...chosen].map((i) => ({ oldText: lines[i].replace(/\r\n/g, "\n"), newText: lines[i].replace(" = 1;", " = 2;").replace(/\r\n/g, "\n") }));
            const expected = encode(lines.map((line, i) => chosen.has(i) ? line.replace(" = 1;", " = 2;") : line).join(""));
            const samples: number[] = [];
            let coldMs = 0;
            let failureCount = 0;
            for (let i = 0; i < Number(process.env.CHARSET_BENCH_RUNS || 20); i++) {
              const testDir = mkdtempSync(join(root, "run-"));
              const file = join(testDir, "fixture.c");
              writeFileSync(join(testDir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: encoding, verifyWrite: true }));
              writeFileSync(file, original);
              const start = performance.now();
              try { await execute(`${encoding}-${targetBytes}-${count}-${i}`, { path: file, edits }); }
              catch { failureCount++; }
              const elapsed = performance.now() - start;
              if (i === 0) coldMs = elapsed;
              else if (i > 1) samples.push(elapsed);
              if (failureCount === 0) expect(readFileSync(file).equals(expected)).toBe(true);
              rmSync(testDir, { recursive: true, force: true });
            }
            expect(failureCount).toBe(0);
            rows.push({ encoding, targetBytes, bytes: original.length, edits: count, coldMs, samples, failureCount,
              p50Ms: quantile(samples, 0.5), p95Ms: quantile(samples, 0.95) });
          }
        }
      }
      writeFileSync(process.env.CHARSET_BENCH_OUT!, JSON.stringify({
        platform: process.platform, arch: process.arch, node: process.version, pi: VERSION,
        cpu: cpus()[0]?.model, maxRssKiB: process.resourceUsage().maxRSS,
        rows,
      }, null, 2));
    } finally {
      process.chdir(project);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
