// Run from the repository root. Each sample measures a fresh Node process.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Session } from "node:inspector/promises";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const baseline = "bed85e5367a7f6d502ac993d46571548e9ce4d63";
const [variant, size, profile] = process.argv.slice(2);
if (!variant) {
  const samples = [];
  for (const size of ["dense", "heavy"]) {
    for (const variant of ["original","bounded","bounded","original","original","bounded","bounded","original"]) {
      const stdout = execFileSync(process.execPath, ["--disable-warning=ExperimentalWarning","--expose-gc", fileURLToPath(import.meta.url), variant, size], {encoding:"utf8"});
      samples.push(JSON.parse(stdout));
    }
    assert.equal(new Set(samples.filter(s => s.size === size).map(s => s.digest)).size, 1);
  }
  console.log(JSON.stringify(samples,null,2));
} else {
  const { DEFAULT_MAX_BYTES, truncateLine, truncateHead } = await import("@earendil-works/pi-coding-agent");
  const version = JSON.parse(readFileSync("node_modules/@earendil-works/pi-coding-agent/package.json")).version;
  const source = variant === "original" ? execFileSync("git",["show",baseline+":src/grep.ts"],{encoding:"utf8"}) : readFileSync("src/grep-core.ts","utf8");
  const start = source.indexOf("  const contextValue =");
  const end = source.indexOf("  let output = truncation.content;",start);
  assert.ok(start >= 0 && end > start);
  const code = stripTypeScriptTypes(source.slice(start,end));
  const format = new Function("input","matches","formatPath","readLines","truncateLine","truncateHead",
    "DEFAULT_MAX_BYTES","DEFAULT_GREP_MAX_BYTES","lines","emitHashlines",code+"\nreturn {truncation, linesTruncated};");
  const names = ["a控制.c","b模块.c","c数据.c"];
  const chars = ["控制","模块","𠀀"];
  const count = size === "heavy" ? 384 : 96;
  const rows = names.map((_,f) => Array.from({length:count},(_,i) => `int HIT_${i}; // ${chars[f]}`));
  const matches = rows.flatMap((r,file)=>r.map((_,i)=>({file,line:i+1})));
  const session = new Session();
  if (profile) {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval",{interval:100});
    await session.post("Profiler.start");
  }
  global.gc();
  const snapshot = () => {
    const {heapUsed,external,arrayBuffers,rss} = process.memoryUsage();
    return {rss,peakKiB:process.resourceUsage().maxRSS,heapUsed,external,arrayBuffers};
  };
  const before = snapshot();
  let joined, joinedBytes;
  const host = (text, options) => {
    joined = snapshot();
    joinedBytes = Buffer.byteLength(text);
    return truncateHead(text,options);
  };
  const time = performance.now();
  const lines = { count: i => rows[i].length, text: (i, line) => rows[i][line - 1] };
  const result = format({context:size === "heavy" ? 128 : 64},matches,i=>names[i],i=>rows[i],truncateLine,host,
    DEFAULT_MAX_BYTES,DEFAULT_MAX_BYTES,lines,false);
  const ms = performance.now()-time;
  const after = snapshot();
  if (variant === "bounded") assert.ok(joinedBytes <= DEFAULT_MAX_BYTES + 128);
  let cpu;
  if (profile) {
    const {profile:p} = await session.post("Profiler.stop");
    cpu = Object.entries(Object.groupBy(p.nodes, n => n.callFrame.functionName || "(formatter/anonymous)")).map(([name,nodes])=>[name,nodes.reduce((s,n)=>s+(n.hitCount||0),0)]).sort((a,b)=>b[1]-a[1]).slice(0,10);
    session.disconnect();
  }
  console.log(JSON.stringify({variant,size,version,ms,before,joined,after,joinedBytes,cpu,digest:createHash("sha256").update(JSON.stringify(result)).digest("hex")}));
}
