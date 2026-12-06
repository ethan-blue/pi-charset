#!/usr/bin/env node
// pi-charset team CI, pre-commit hook & MCP setup CLI:
// - `pi-charset check [--staged | --diff <ref> | <paths...>] [--strict-eol] [--json]`
// - `pi-charset install-hook [--strict-eol] [--force]`
// - `pi-charset mcp-config [--client codex|antigravity|claude|generic]`
// - `pi-charset scan [scan-encoding.mjs args...]`
// - `pi-charset hints [dir]`
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import micromatch from "micromatch";
import {
  CANDIDATES,
  classifyBufferCore,
  detectEolCore,
  detectProjectHintsCore,
  normEnc,
  stripJsonComments,
} from "./charset-core.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCANNER = path.join(HERE, "scan-encoding.mjs");
const CONFIG_NAME = ".pi-charset.json";
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);

const configCache = new Map();
function findConfig(startDir) {
  let cur = path.resolve(startDir);
  const visited = [];
  while (true) {
    if (configCache.has(cur)) {
      const hit = configCache.get(cur);
      for (const d of visited) configCache.set(d, hit);
      return hit;
    }
    visited.push(cur);
    const p = path.join(cur, CONFIG_NAME);
    if (fs.existsSync(p)) {
      let entry;
      try {
        entry = { configDir: cur, configPath: p, config: JSON.parse(stripJsonComments(fs.readFileSync(p, "utf8"))) };
      } catch (e) {
        entry = { configDir: cur, configPath: p, config: null, parseError: e.message };
      }
      for (const d of visited) configCache.set(d, entry);
      return entry;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      for (const d of visited) configCache.set(d, null);
      return null;
    }
    cur = parent;
  }
}

function scoreSpecificity(pattern) {
  return pattern.split("/").reduce((s, seg) => s + (seg === "**" ? 1 : seg === "*" ? 2 : /[*?]/.test(seg) ? 5 : 10), 0);
}

function ruleForFile(absPath, found) {
  if (!found?.config) return { sourceEncoding: "UTF-8", writeEncoding: "UTF-8", protectUtf8: true, force: false, newFileLineEnding: null, autoCandidates: CANDIDATES };
  const cfg = found.config;
  const rel = path.relative(found.configDir, absPath).replace(/\\/g, "/");
  let best = null;
  if (Array.isArray(cfg.overrides)) {
    const hits = cfg.overrides
      .map((r, i) => ({ r, i, score: scoreSpecificity(r.pattern || "") }))
      .filter(({ r }) => r.pattern && micromatch.isMatch(rel, r.pattern, r.pattern.includes("/") ? undefined : { matchBase: true }))
      .sort((a, b) => b.score - a.score || a.i - b.i);
    best = hits[0]?.r ?? null;
  }
  const sourceEncoding = normEnc(best?.encoding ?? cfg.sourceEncoding ?? "UTF-8");
  const writeEncoding = normEnc(best?.writeEncoding ?? (best?.encoding ? best.encoding : cfg.writeEncoding ?? sourceEncoding));
  return {
    sourceEncoding,
    writeEncoding,
    protectUtf8: best?.protectUtf8 ?? cfg.protectUtf8 ?? true,
    preferSourceOverUtf8: best?.preferSourceOverUtf8 ?? cfg.preferSourceOverUtf8 ?? false,
    force: best?.force === true,
    newFileLineEnding: best?.newFileLineEnding ?? cfg.newFileLineEnding ?? null,
    autoCandidates: best?.autoCandidates ?? cfg.autoCandidates ?? CANDIDATES,
  };
}

function encodingCompatible(actual, expected) {
  const a = normEnc(actual).toUpperCase();
  const e = normEnc(expected).toUpperCase();
  if (a === e) return true;
  if (e === "GB18030" && (a === "GBK" || a === "GB2312")) return true;
  if (e === "GBK" && a === "GB2312") return true;
  return false;
}

function collectFiles(targetPath, acc) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { acc.push(targetPath); return; }
  if (!st.isDirectory()) return;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name === CONFIG_NAME) continue;
    collectFiles(path.join(targetPath, entry.name), acc);
  }
}

function gitChangedFiles(cwd, args) {
  const out = execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((rel) => path.resolve(cwd, rel)).filter((p) => fs.existsSync(p));
}

function runCheck(args) {
  const cwd = process.cwd();
  let staged = false;
  let diffRef = null;
  let strictEol = false;
  let jsonOut = false;
  let cliEncoding = null;
  let cliEol = null;
  let cliPreferLegacy = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--staged") staged = true;
    else if (a === "--diff" && i + 1 < args.length) diffRef = args[++i];
    else if (a === "--strict-eol") strictEol = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--encoding" && i + 1 < args.length) cliEncoding = normEnc(args[++i]);
    else if (a === "--eol" && i + 1 < args.length) {
      const v = args[++i].toUpperCase();
      if (v === "CRLF" || v === "LF") cliEol = v;
    } else if (a === "--prefer-legacy") cliPreferLegacy = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: pi-charset check [--staged | --diff <ref> | <paths...>] [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--json]");
      process.exit(0);
    } else if (!a.startsWith("-")) targets.push(path.resolve(cwd, a));
    else { console.error(`Unknown option: ${a}`); process.exit(2); }
  }

  let files = [];
  if (staged) files = gitChangedFiles(cwd, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"]);
  else if (diffRef) files = gitChangedFiles(cwd, ["diff", "--name-only", "--diff-filter=ACMR", diffRef]);
  else {
    const roots = targets.length ? targets : [cwd];
    for (const r of roots) collectFiles(r, files);
  }

  const baseDir =
    !staged && !diffRef && targets.length === 1 && fs.existsSync(targets[0]) && fs.statSync(targets[0]).isDirectory()
      ? targets[0]
      : cwd;

  const violations = [];
  let checked = 0;
  for (const abs of files) {
    if (path.basename(abs) === CONFIG_NAME) continue;
    const found = findConfig(path.dirname(abs));
    if (found?.parseError) {
      violations.push({ file: path.relative(baseDir, found.configPath).replace(/\\/g, "/"), code: "INVALID_CONFIG", detail: found.parseError });
      continue;
    }
    const baseRule = ruleForFile(abs, found);
    const rule = found
      ? baseRule
      : {
          ...baseRule,
          ...(cliEncoding ? { sourceEncoding: cliEncoding, writeEncoding: cliEncoding } : {}),
          ...(cliEol ? { newFileLineEnding: cliEol } : {}),
          ...(cliPreferLegacy ? { preferSourceOverUtf8: true } : {}),
        };
    const enforcePolicy = Boolean(found || cliEncoding);
    let buf;
    try { buf = fs.readFileSync(abs); } catch { continue; }
    const orderedCandidates = [rule.sourceEncoding, ...rule.autoCandidates].filter((e, idx, arr) => e && arr.indexOf(e) === idx);
    const v = classifyBufferCore(buf, orderedCandidates, {
      sourceEncoding: rule.sourceEncoding,
      preferSourceOverUtf8: rule.preferSourceOverUtf8,
    });
    if (v.kind === "binary") continue;
    checked++;
    const rel = path.relative(baseDir, abs).replace(/\\/g, "/");
    const eol = detectEolCore(buf, v.kind);

    if (v.kind === "unknown") {
      // force:true only applies to BOM-less undecodable files (never overrides damaged BOMs).
      const hasBom = (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) || (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)));
      if (!rule.force || hasBom) {
        violations.push({ file: rel, code: "UNKNOWN_ENCODING", detail: "Damaged or undecodable non-ASCII bytes" });
        continue;
      }
    }
    if (eol === "MIXED") {
      violations.push({ file: rel, code: "MIXED_EOL", detail: `Mixed CRLF and LF line endings (${v.enc})` });
    }
    if (strictEol && rule.newFileLineEnding && eol !== "NONE" && eol !== "MIXED" && eol !== rule.newFileLineEnding) {
      violations.push({ file: rel, code: "EOL_MISMATCH", detail: `Expected ${rule.newFileLineEnding}, found ${eol}` });
    }
    if (enforcePolicy && v.kind !== "ascii" && v.kind !== "empty" && !rule.force) {
      const utf8Protected = rule.protectUtf8 && (v.kind === "utf8" || v.kind === "utf8-bom") && rule.writeEncoding.toUpperCase() === rule.sourceEncoding.toUpperCase();
      if (!utf8Protected && !encodingCompatible(v.enc, rule.writeEncoding)) {
        violations.push({ file: rel, code: "ENCODING_MISMATCH", detail: `Found ${v.enc}, expected ${rule.writeEncoding}` });
      }
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ ok: violations.length === 0, checked, violations }, null, 2));
  } else if (violations.length === 0) {
    console.log(`[pi-charset check] OK: ${checked} file(s) verified, 0 violations.`);
  } else {
    console.error(`[pi-charset check] FAILED: ${violations.length} violation(s) across ${checked} file(s):`);
    for (const v of violations) {
      console.error(`  [${v.code}] ${v.file}: ${v.detail}`);
    }
  }
  process.exit(violations.length === 0 ? 0 : 1);
}

function runInstallHook(args) {
  const cwd = process.cwd();
  const strictEol = args.includes("--strict-eol");
  const force = args.includes("--force");
  const preferLegacy = args.includes("--prefer-legacy");
  let encoding = "";
  let eol = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--encoding" && i + 1 < args.length) encoding = args[++i].replace(/[^A-Za-z0-9._-]/g, "");
    else if (args[i] === "--eol" && i + 1 < args.length) {
      const v = args[++i].toUpperCase();
      if (v === "CRLF" || v === "LF") eol = v;
    }
  }
  if (args.includes("--help") || args.includes("-h")) {
    console.log("Usage: pi-charset install-hook [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--force]");
    process.exit(0);
  }
  let gitCommonDir;
  try {
    gitCommonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8", windowsHide: true }).trim();
  } catch {
    console.error("[pi-charset install-hook] Not inside a Git repository.");
    process.exit(1);
  }
  const hooksDir = path.resolve(cwd, gitCommonDir, "hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, "pre-commit");
  const MARKER = "# pi-charset-managed-hook";
  if (fs.existsSync(hookPath) && !force) {
    const existing = fs.readFileSync(hookPath, "utf8");
    if (!existing.includes(MARKER)) {
      console.error(
        `[pi-charset install-hook] Refused to overwrite existing custom hook: ${hookPath}\n` +
          `Append 'npx --no-install pi-charset check --staged${strictEol ? " --strict-eol" : ""}' manually or re-run with --force.`,
      );
      process.exit(1);
    }
  }
  const cliPosix = path.join(HERE, "pi-charset-cli.mjs").replace(/\\/g, "/");
  const extraParts = [
    encoding ? `--encoding ${encoding}` : "",
    eol ? `--eol ${eol}` : "",
    preferLegacy ? "--prefer-legacy" : "",
    strictEol ? "--strict-eol" : "",
  ].filter(Boolean);
  const extraFlags = extraParts.length ? " " + extraParts.join(" ") : "";
  const script = [
    "#!/bin/sh",
    MARKER,
    "set -e",
    `if [ -f "${cliPosix}" ]; then`,
    `  node "${cliPosix}" check --staged${extraFlags}`,
    "else",
    `  npx --no-install pi-charset check --staged${extraFlags}`,
    "fi",
    "",
  ].join("\n");
  fs.writeFileSync(hookPath, script, { encoding: "utf8", mode: 0o755 });
  try { fs.chmodSync(hookPath, 0o755); } catch { /* Windows NTFS ignores POSIX mode bits */ }
  console.log(`[pi-charset install-hook] Installed pre-commit encoding gate at ${hookPath}${extraFlags ? ` (${extraFlags.trim()})` : ""}.`);
  process.exit(0);
}

function runMcpConfig(args) {
  let client = "generic";
  const mcpArgs = ["-y", "-p", "pi-charset", "pi-charset-mcp"];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--client" && i + 1 < args.length) client = args[++i].toLowerCase();
    else if (a === "--encoding" && i + 1 < args.length) mcpArgs.push("--encoding", args[++i]);
    else if (a === "--eol" && i + 1 < args.length) mcpArgs.push("--eol", args[++i]);
    else if (a === "--prefer-legacy" || a === "--hashlines" || a === "--auto-commit") mcpArgs.push(a);
    else if (!a.startsWith("-")) client = a.toLowerCase();
  }
  const mcpBinPosix = path.join(HERE, "pi-charset-mcp.mjs").replace(/\\/g, "/");
  const cliArgsStr = mcpArgs.join(" ");
  const blocks = [];
  if (client === "codex" || client === "generic") {
    blocks.push([
      "# Codex — one-command CLI install (no .pi-charset.json needed):",
      `codex mcp add pi-charset -- npx ${cliArgsStr}`,
      "",
      "# Or ~/.codex/config.toml:",
      "[mcp_servers.pi-charset]",
      'command = "npx"',
      `args = ${JSON.stringify(mcpArgs)}`,
      `# Local checkout alternative: command = "node", args = ${JSON.stringify([mcpBinPosix, ...mcpArgs.slice(4)])}`,
    ].join("\n"));
  }
  if (client === "antigravity" || client === "generic") {
    blocks.push([
      "// Antigravity / Cursor / Windsurf (no .pi-charset.json needed in repo):",
      JSON.stringify(
        {
          mcpServers: {
            "pi-charset": {
              command: "npx",
              args: mcpArgs,
            },
          },
        },
        null,
        2,
      ),
    ].join("\n"));
  }
  if (client === "claude" || client === "generic") {
    blocks.push([
      "# Claude Code CLI (no .pi-charset.json needed):",
      `claude mcp add pi-charset -- npx ${cliArgsStr}`,
    ].join("\n"));
  }
  if (blocks.length === 0) {
    console.error(`Unknown client "${client}". Use codex | antigravity | claude | generic.`);
    process.exit(2);
  }
  console.log(blocks.join("\n\n"));
  process.exit(0);
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log([
    "pi-charset CLI — encoding governance, pre-commit hook & MCP setup",
    "  pi-charset check [--staged | --diff <ref> | <paths...>] [--strict-eol] [--json]",
    "  pi-charset install-hook [--strict-eol] [--force]",
    "  pi-charset mcp-config [--client codex|antigravity|claude|generic]",
    "  pi-charset scan [dir] [--init [--force]] [--dry-run] [--damaged] [--list-unknown]",
    "  pi-charset hints [dir]",
  ].join("\n"));
  process.exit(0);
}
if (cmd === "check") runCheck(rest);
else if (cmd === "install-hook") runInstallHook(rest);
else if (cmd === "mcp-config") runMcpConfig(rest);
else if (cmd === "scan") {
  try {
    execFileSync(process.execPath, [SCANNER, ...rest], { stdio: "inherit" });
  } catch (e) {
    process.exit(e.status ?? 1);
  }
} else if (cmd === "hints") {
  const hints = detectProjectHintsCore(path.resolve(process.cwd(), rest[0] || "."));
  console.log(hints.length ? hints.join("\n") : "No .editorconfig / .gitattributes / pom.xml / CMakeLists.txt encoding hints found.");
} else {
  console.error(`Unknown subcommand "${cmd}". Run "pi-charset --help".`);
  process.exit(2);
}
