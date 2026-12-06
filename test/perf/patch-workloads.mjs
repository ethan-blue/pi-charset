// Run after npm run build. Set CHARSET_DIST to measure another build with the same driver.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const dist = resolve(process.env.CHARSET_DIST ?? "dist");
const load = (name) => import(pathToFileURL(resolve(dist, name)).href);
const { planHunks } = await load("edit/patch.js");
const repeated = Array(24_000).fill("    value++;");
const ordinary = Array.from({ length: 24_000 }, (_, i) => `int value_${i};`);
for (const [name, rows, context] of [["ordinary", ordinary, 3], ["repeated", repeated, 1024]]) {
  const source = [...rows, "return value;"].join("\r\n");
  const oldLines = [...rows.slice(-context), "return value;"];
  const expected = [...rows.slice(0, -context), "return total;"].join("\r\n");
  const hunk = { oldLines, newLines: ["return total;"], atEndOfFile: false,
    oldNoNewlineAtEof: false, newNoNewlineAtEof: false };
  const samples = [];
  for (let i = 0; i < 10; i++) {
    const start = performance.now();
    const plan = planHunks(source, [hunk]);
    const ms = performance.now() - start;
    assert.equal(plan.after, expected);
    if (i > 0) samples.push(ms);
  }
  samples.sort((a, b) => a - b);
  console.log(JSON.stringify({ name, node: process.version, medianMs: samples[4], samples }));
}

if (global.gc) {
  const mod = await load("edit/hashline.js");
  const text = Buffer.from("x\n".repeat(1_000_000)).toString();
  const indexes = [];
  const makeIndex = () => mod.SourceLines ? new mod.SourceLines(text) : mod.indexLines(text);
  makeIndex();
  global.gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 3; i++) indexes.push(makeIndex());
  global.gc();
  const retainedHeapBytes = Math.round((process.memoryUsage().heapUsed - before) / indexes.length);
  for (const lines of indexes) assert.equal(lines.length, 1_000_000);
  console.log(JSON.stringify({ name: "retained line index", retainedHeapBytes }));
}
