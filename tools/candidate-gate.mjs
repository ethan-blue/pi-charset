#!/usr/bin/env node
// Candidate package gate (release workflow, review §7): pack the real tarball, stage it under
// node_modules/pi-charset with the prebuilt native binary and its runtime dependencies, then start BOTH
// backends from inside that package and run the Node/Rust contract and counterexample differentials
// against them. Also enforces size budgets. Nothing is published until this passes.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const opt = Object.fromEntries(argv.map((a, i, arr) => (a.startsWith("--") ? [a.slice(2), arr[i + 1] && !arr[i + 1].startsWith("--") ? arr[i + 1] : true] : null)).filter(Boolean));
const artifactExt = process.platform === "win32" ? ".exe" : "";
const artifact = opt.artifact ? path.resolve(ROOT, opt.artifact) : path.join(ROOT, "rust", "target", "release", `pi-charset-mcp${artifactExt}`);
const artifactName = `pi-charset-mcp-${process.platform}-${process.arch}${artifactExt}`;
const offline = opt.offline === true;
const fail = (msg) => { console.error(`[candidate-gate] ERROR: ${msg}`); process.exit(1); };
const MiB = 1024 * 1024;
const BUDGET = { binaryBytes: 6 * MiB, tarballBytes: 8 * MiB };

const nodeDir = path.dirname(process.execPath);
const npmCliCandidates = [
  process.env.npm_execpath,
  path.join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
  path.join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].filter((p) => p && fs.existsSync(p));
const npmCli = npmCliCandidates[0] ?? null;
const npmCmd = npmCli ? process.execPath : (process.platform === "win32" ? "npm.cmd" : "npm");
const npmArgsFor = (...args) => (npmCli ? [npmCli, ...args] : args);
const skipTests = opt["skip-tests"] === true;

if (!fs.existsSync(artifact)) fail(`native binary not found at ${artifact}`);
const artifactSize = fs.statSync(artifact).size;
if (artifactSize > BUDGET.binaryBytes) fail(`native binary is ${(artifactSize / MiB).toFixed(2)} MiB, budget ${BUDGET.binaryBytes / MiB} MiB`);

// 1. Pack the real tarball.
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "pi-charset-candidate-"));
const packOut = execFileSync(npmCmd, npmArgsFor("pack", "--pack-destination", stage, "--json"), { cwd: ROOT, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
const pack = JSON.parse(packOut)[0];
const tgzPath = path.join(stage, pack.filename);
if (pack.size > BUDGET.tarballBytes) fail(`tarball is ${(pack.size / MiB).toFixed(2)} MiB, budget ${BUDGET.tarballBytes} MiB`);

// 2. Stage the package exactly as a user would receive it.
const pkgDir = path.join(stage, "node_modules", "pi-charset");
fs.mkdirSync(pkgDir, { recursive: true });
execFileSync("tar", ["-xzf", pack.filename, "-C", "node_modules/pi-charset", "--strip-components=1"], { cwd: stage, windowsHide: true });
fs.mkdirSync(path.join(pkgDir, "bin"), { recursive: true });
fs.copyFileSync(artifact, path.join(pkgDir, "bin", artifactName));
if (process.platform !== "win32") fs.chmodSync(path.join(pkgDir, "bin", artifactName), 0o755);
const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));

// 3. Runtime dependencies only (no Pi peers): install inside the staged package.
const npmArgs = npmArgsFor("install", "--omit=dev", "--omit=peer", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock");
if (offline) npmArgs.push("--offline");
const install = spawnSync(npmCmd, npmArgs, { cwd: pkgDir, encoding: "utf8", windowsHide: true });
if (install.status !== 0) fail(`staging npm install failed:\n${install.stderr || install.stdout}`);

const nodeBin = path.join(pkgDir, "tools", "pi-charset-mcp.mjs");
const rustBin = path.join(pkgDir, "bin", artifactName);
if (!fs.existsSync(nodeBin)) fail(`staged package has no Node launcher at ${nodeBin}`);
if (!fs.existsSync(path.join(pkgDir, "dist", "mcp", "server.js"))) fail("staged package has no compiled dist/mcp/server.js");

// 4. Both backends must answer initialize from inside the package.
const handshake = (cmd, args) => {
  const r = spawnSync(cmd, args, { input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {} } })}\n`, encoding: "utf8", windowsHide: true, timeout: 20000 });
  const line = r.stdout.split("\n").find((l) => l.includes('"serverInfo"'));
  if (!line) fail(`no initialize response from ${cmd}\n${r.stderr}`);
  return JSON.parse(line).result.serverInfo;
};
const nodeInfo = handshake(process.execPath, [nodeBin, "--cwd", stage]);
const rustInfo = handshake(rustBin, ["--cwd", stage]);
if (nodeInfo.name !== "pi-charset-mcp" || nodeInfo.version !== pkg.version) fail(`Node backend identity ${JSON.stringify(nodeInfo)} != package ${pkg.version}`);
if (rustInfo.engine !== "rust-native" || rustInfo.version !== pkg.version) fail(`native backend identity ${JSON.stringify(rustInfo)} != package ${pkg.version}`);

console.log(`[candidate-gate] staged ${pack.filename} (${(pack.size / MiB).toFixed(2)} MiB) + ${artifactName} (${(artifactSize / MiB).toFixed(2)} MiB)`);
console.log(`[candidate-gate] node backend: ${JSON.stringify(nodeInfo)}`);
console.log(`[candidate-gate] rust backend: ${JSON.stringify(rustInfo)}`);
if (skipTests) { console.log("[candidate-gate] OK (tests skipped)"); process.exit(0); }

// 5. Contract + counterexample + property differentials, both backends started from the staged package.
const suites = [
  "test/rust-differential.test.ts",
  "test/review-v021-differential.test.ts",
  "test/review-v021-search-freshness.test.ts",
  "test/review-v021-properties.test.ts",
  "test/pi-native-bridge.test.ts",
  "test/pi-cli-end-to-end.test.ts",
];
const vitest = spawnSync(process.execPath, [path.join(ROOT, "node_modules", "vitest", "vitest.mjs"), "run", ...suites], {
  cwd: ROOT, encoding: "utf8", windowsHide: true, timeout: 20 * 60 * 1000,
  env: { ...process.env, PI_CHARSET_REQUIRE_RUST: "1", PI_CHARSET_NODE_MCP_BIN: nodeBin, PI_CHARSET_RUST_MCP_BIN: rustBin },
});
const summary = vitest.stdout.split("\n").filter((l) => /Test Files|Tests |Duration/.test(l));
console.log(summary.map((l) => `[candidate-gate] ${l.trim()}`).join("\n"));
if (vitest.status !== 0) {
  console.error(vitest.stdout.slice(-6000));
  console.error(vitest.stderr.slice(-2000));
  fail("differential suites failed against the staged package");
}
fs.rmSync(stage, { recursive: true, force: true });
console.log("[candidate-gate] OK");
