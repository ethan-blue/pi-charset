#!/usr/bin/env node
// Matched native MCP benchmarks. Both executables use the same synthetic corpus and byte oracles.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import iconv from "iconv-lite";

const [reference, candidate] = process.argv.slice(2).map((p) => resolve(p));
if (!reference || !candidate) throw new Error("Pass the released baseline binary and the rebuilt candidate binary.");
const root = await mkdtemp(join(tmpdir(), "pi-charset-native-bench-"));
const code = "// 电机控制模块：校验 GBK 读写与尾延迟\r\n";
const text = (i) => `int motor_speed = ${i};\r\n` + code.repeat(660);
const bytes = (value) => iconv.encode(text(value), "GBK");
const quantile = (arr, q) => [...arr].sort((a,b) => a-b)[Math.ceil(arr.length * q) - 1];
const cases = ["read", "checkedWrite", "unchangedWrite", "checkedEdit", "patch4", "hotGrep", "hotGrep16"];
const ready = { protocolVersion: "2025-03-26", capabilities: {} };

async function run(bin) {
  const child = spawn(bin, ["--cwd", root], { env: { ...process.env, RAYON_NUM_THREADS: "4" }, windowsHide: true });
  const lineInput = createInterface({ input: child.stdout });
  const pending = new Map();
  let id = 0;
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s) => { stderr += s; });
  child.once("exit", () => {
    for (const handler of pending.values()) handler({ error: { message: stderr || "Native process exited" } });
  });
  lineInput.on("line", (line) => {
    const message = JSON.parse(line);
    pending.get(message.id)?.(message);
  });
  const request = (method, params) => new Promise((res, rej) => {
    const current = ++id;
    const timer = setTimeout(() => { pending.delete(current); rej(new Error(`Timed out: ${method}`)); }, 20_000);
    pending.set(current, (message) => {
      clearTimeout(timer);
      pending.delete(current);
      if (message.error || message.result.isError) rej(new Error(JSON.stringify(message.error ?? message.result)));
      else res(message.result);
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: current, method, params }) + "\n");
  });
  const tool = (name, args) => request("tools/call", { name, arguments: args });
  const samples = Object.fromEntries(cases.map((name) => [name, []]));
  try {
    const server = (await request("initialize", ready)).serverInfo;
    const one = "motor-0.c";
    const g = async () => {
      const r = await tool("charset_grep", { pattern: "GREP_BENCH_MARKER", literal: true });
      assert.equal(r.structuredContent.matchCount, 1);
      assert.equal(r.content[0].text, "lookup.c:1: // GREP_BENCH_MARKER");
    };
    const cold = performance.now();
    await g();
    const coldMs = performance.now() - cold;
    let current = 100;
    const rec = async (name, i, call) => {
      const start = performance.now();
      const result = await call();
      if (i >= 3) samples[name].push(performance.now() - start);
      return result;
    };
    const assertFile = async (file, value) => assert.deepEqual(await readFile(join(root, file)), bytes(value));
    for (let i = 0; i < 18; i++) {
      const read = await rec("read", i, () => tool("charset_read", { path: one, limit: 2 }));
      assert.ok(read.content[0].text.includes(`motor_speed = ${current}`));
      const write = await rec("checkedWrite", i, () =>
        tool("charset_write", { path: one, content: text(current + 1), expectedVersion: read.structuredContent.version }));
      await assertFile(one, ++current);
      await rec("unchangedWrite", i, () =>
        tool("charset_write", { path: one, content: text(current), expectedVersion: write.structuredContent.version }));
      const edit = await rec("checkedEdit", i, () => tool("charset_edit", {
        path: one, expectedVersion: write.structuredContent.version,
        edits: [{ oldText: `motor_speed = ${current}`, newText: `motor_speed = ${current + 1}` }],
      }));
      assert.equal(edit.structuredContent.verified, true);
      await assertFile(one, ++current);
      const patch = ["*** Begin Patch"];
      for (let f = 1; f <= 4; f++) {
        patch.push(`*** Update File: motor-${f}.c`, "@@", `-int motor_speed = ${100 + i};`, `+int motor_speed = ${101 + i};`);
      }
      patch.push("*** End Patch");
      await rec("patch4", i, () => tool("charset_apply_patch", { patch: patch.join("\n") }));
      for (let f = 1; f <= 4; f++) await assertFile(`motor-${f}.c`, 101 + i);
      await g();
      await rec("hotGrep", i, g);
      await rec("hotGrep16", i, () => Promise.all(Array.from({ length: 16 }, g)));
    }
    return { server, coldMs, samples };
  } finally {
    lineInput.close();
    if (child.exitCode === null) {
      child.stdin.end();
      const timeout = setTimeout(() => child.kill(), 3000);
      await once(child, "exit").catch(() => undefined);
      clearTimeout(timeout);
    }
  }
}

try {
  await writeFile(join(root, ".pi-charset.json"), '{"sourceEncoding":"GBK"}\n');
  await writeFile(join(root, "lookup.c"), "// GREP_BENCH_MARKER\n");
  for (let f = 0; f < 300; f++) await writeFile(join(root, `fixture-${f}.c`), iconv.encode(code.repeat(8), "GBK"));
  const runs = [];
  for (const [label, executable] of [["A", reference], ["B", candidate], ["B", candidate], ["A", reference]]) {
    for (let f = 0; f <= 4; f++) await writeFile(join(root, `motor-${f}.c`), bytes(100));
    runs.push({ label, ...(await run(executable)) });
  }
  const summary = Object.fromEntries(cases.map((name) => [name, Object.fromEntries(["A", "B"].map((label) => {
    const sample = runs.filter((r) => r.label === label).flatMap((r) => r.samples[name]);
    return [label, { p50: quantile(sample, 0.5), p95: quantile(sample, 0.95), n: sample.length }];
  }))]));
  console.log(JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, runs, summary }, null, 2));
} finally {
  await rm(root, { recursive: true, force: true });
}
