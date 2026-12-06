#!/usr/bin/env node
// Reproducible microbenchmark for SourceLines (forward, reverse, repeated) and multiline C outline.
// Supports CHARSET_DIST=<path-to-dist> so ABBA comparisons can run against baseline and candidate builds.
import { performance } from "node:perf_hooks";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const distDir = path.resolve(process.env.CHARSET_DIST || path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "dist"));
const hashlineMod = await import(pathToFileURL(path.join(distDir, "edit", "hashline.js")).href);
const readViewMod = await import(pathToFileURL(path.join(distDir, "read-view.js")).href);

const { SourceLines } = hashlineMod;
const { buildFileOutline } = readViewMod;

function pct(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Number(sorted[idx].toFixed(3));
}

function measure(runs, warmup, fn) {
  for (let i = 0; i < warmup; i++) fn();
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return { p50Ms: pct(samples, 0.5), p95Ms: pct(samples, 0.95), minMs: pct(samples, 0) };
}

// 1. 50,000-line CRLF text for SourceLines access patterns.
const LINE_COUNT = 50_000;
const text50k = Array.from({ length: LINE_COUNT }, (_, i) => `int sensor_value_${i} = ${i * 3}; // sample`).join("\r\n") + "\r\n";

const reverseRes = measure(9, 2, () => {
  const sl = new SourceLines(text50k);
  let acc = 0;
  for (let i = sl.length - 1; i >= 0; i--) acc += sl.at(i).bodyEnd;
  return acc;
});

const repeatedRes = measure(9, 2, () => {
  const sl = new SourceLines(text50k);
  let acc = 0;
  for (let i = 0; i < 50_000; i++) acc += sl.at(49_919).bodyEnd; // 49919 % 256 === 255
  return acc;
});

const forwardRes = measure(9, 2, () => {
  const sl = new SourceLines(text50k);
  let acc = 0;
  for (let i = 0; i < sl.length; i++) acc += sl.at(i).bodyEnd;
  return acc;
});

// 2. 5,000 multiline C functions (~35,000 lines) for buildFileOutline.
const cFuncs = [];
for (let i = 0; i < 5_000; i++) {
  cFuncs.push(
    `static int\ncompute_motor_${i}(\n    int speed,\n    int torque\n)\n{\n    return speed + torque + ${i};\n}\n`,
  );
}
const cText = cFuncs.join("\r\n");

const outlineRes = measure(7, 2, () => {
  const out = buildFileOutline(cText, "motor_bench.c", { limit: 250 });
  if (out.symbols !== 5_000) throw new Error(`Expected 5000 symbols, got ${out.symbols}`);
  return out.symbols;
});

const report = {
  distDir,
  platform: process.platform,
  node: process.version,
  benchmarks: {
    reverse50kCrlf: reverseRes,
    repeated50kWorstCase: repeatedRes,
    forward50kCrlf: forwardRes,
    outline5kMultilineC: outlineRes,
  },
};

console.log(JSON.stringify(report, null, 2));
