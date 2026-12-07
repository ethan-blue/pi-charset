#!/usr/bin/env node
// pi-charset team CI, pre-commit hook, doctor & MCP setup CLI — powered by the exact same compiled core (`dist/`)
// as the Pi extension and `pi-charset-mcp` (zero classifier drift across Pi, MCP, and CLI).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadRuntime, runtimeMode } from "./runtime.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SCANNER = path.join(HERE, "scan-encoding.mjs");
const CONFIG_NAME = ".pi-charset.json";
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);

function failArg(msg) {
  console.error(`[pi-charset] ${msg}`);
  process.exit(2);
}

function readPackageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;
  } catch {
    return "0.0.0";
  }
}

async function loadCore() {
  const names = ["config", "encoding/classify", "encoding/converter", "encoding/line-endings",
    "maintenance", "grep-core", "version", "diagnostics/incidents", "setup/adapters"];
  const modules = await Promise.all(names.map(loadRuntime));
  return Object.assign({ runtimeMode: runtimeMode() }, ...modules);
}

function encodingCompatible(actual, expected, normalizeEncoding) {
  const a = normalizeEncoding(actual).toUpperCase();
  const e = normalizeEncoding(expected).toUpperCase();
  if (a === e) return true;
  if (e === "GB18030" && (a === "GBK" || a === "GB2312")) return true;
  if (e === "GBK" && a === "GB2312") return true;
  return false;
}

function collectFiles(targetPath, acc, readErrors) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (e) {
    readErrors?.push({ absPath: targetPath, error: e });
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) { acc.push(targetPath); return; }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch (e) {
    readErrors?.push({ absPath: targetPath, error: e });
    return;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.name === CONFIG_NAME) continue;
    collectFiles(path.join(targetPath, entry.name), acc, readErrors);
  }
}

function gitText(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function gitBuffer(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: null, windowsHide: true, maxBuffer: 50 * 1024 * 1024 });
}

function gitTopLevel(cwd) {
  return gitText(cwd, ["rev-parse", "--show-toplevel"]).trim();
}

/**
 * Resolve the exact staged index blob (stage-0) and raw unquoted path for every staged A/C/M/R file.
 * Uses `-z` so non-ASCII (e.g. Chinese) filenames, spaces, and brackets are never mangled or trimmed.
 */
function gitStagedBlobs(cwd) {
  const topLevel = gitTopLevel(cwd);
  const raw = gitBuffer(topLevel, ["diff", "--cached", "--raw", "-z", "--diff-filter=ACMR"]);
  const parts = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      parts.push(raw.subarray(start, i).toString("utf8"));
      start = i + 1;
    }
  }
  const items = [];
  for (let i = 0; i < parts.length; ) {
    const header = parts[i++];
    if (!header || !header.startsWith(":")) continue;
    const fields = header.slice(1).split(" ");
    const newOid = fields[3];
    const status = fields[4] || "";
    const firstPath = parts[i++];
    const relPath = (status.startsWith("R") || status.startsWith("C")) ? parts[i++] : firstPath;
    if (!relPath || !newOid || /^0+$/.test(newOid)) continue;
    items.push({
      relPath,
      absPath: path.resolve(topLevel, relPath),
      oid: newOid,
      topLevel,
    });
  }
  return { topLevel, items };
}

function gitDiffFiles(cwd, ref) {
  const topLevel = gitTopLevel(cwd);
  const raw = gitBuffer(topLevel, ["diff", "--name-only", "-z", "--diff-filter=ACMR", ref]);
  const items = [];
  let start = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === 0) {
      const relPath = raw.subarray(start, i).toString("utf8");
      start = i + 1;
      if (relPath) items.push({ relPath, absPath: path.resolve(topLevel, relPath), topLevel });
    }
  }
  return { topLevel, items };
}

function gitAttributesFor(topLevel, relPaths) {
  const attrs = new Map();
  if (relPaths.length === 0) return attrs;
  let autocrlf = false;
  try {
    autocrlf = gitText(topLevel, ["config", "--bool", "--get", "core.autocrlf"]).trim() === "true";
  } catch { /* unset */ }

  try {
    const raw = execFileSync(
      "git",
      ["--literal-pathspecs", "check-attr", "-z", "--stdin", "text", "eol", "working-tree-encoding"],
      { cwd: topLevel, input: Buffer.from(relPaths.join("\0") + "\0", "utf8"), encoding: null, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
    const toks = [];
    let s = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === 0) {
        toks.push(raw.subarray(s, i).toString("utf8"));
        s = i + 1;
      }
    }
    for (let i = 0; i + 2 < toks.length; i += 3) {
      const p = toks[i];
      const attr = toks[i + 1];
      const val = toks[i + 2];
      let rec = attrs.get(p);
      if (!rec) {
        rec = { autocrlf, text: "unspecified", eol: "unspecified", workingTreeEncoding: "unspecified" };
        attrs.set(p, rec);
      }
      if (attr === "text") rec.text = val;
      else if (attr === "eol") rec.eol = val;
      else if (attr === "working-tree-encoding") rec.workingTreeEncoding = val;
    }
  } catch {
    for (const p of relPaths) {
      attrs.set(p, { autocrlf, text: "unspecified", eol: "unspecified", workingTreeEncoding: "unspecified" });
    }
  }
  return attrs;
}

function resolveEffectiveHooksDir(cwd) {
  const topLevel = gitTopLevel(cwd);
  let customHooksPath = null;
  try {
    const raw = gitText(topLevel, ["config", "--get", "core.hooksPath"]).trim();
    if (raw) customHooksPath = raw;
  } catch { /* unset */ }
  if (customHooksPath) {
    const resolved = path.isAbsolute(customHooksPath) ? customHooksPath : path.resolve(topLevel, customHooksPath);
    return { hooksDir: resolved, topLevel, customHooksPath };
  }
  const commonDir = gitText(cwd, ["rev-parse", "--git-common-dir"]).trim();
  return { hooksDir: path.resolve(cwd, commonDir, "hooks"), topLevel, customHooksPath: null };
}

function requireVal(args, flag, i) {
  if (i + 1 >= args.length || args[i + 1].startsWith("-")) {
    failArg(`Missing value for ${flag}.`);
  }
  return args[i + 1];
}

async function runCheck(args, core) {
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
    else if (a === "--diff") { diffRef = requireVal(args, a, i); i++; }
    else if (a === "--strict-eol") strictEol = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--encoding") {
      const encRaw = requireVal(args, a, i);
      i++;
      try { cliEncoding = core.normalizeEncoding(encRaw); } catch (e) { failArg(e.message); }
    } else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      cliEol = v;
    } else if (a === "--prefer-legacy") cliPreferLegacy = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: pi-charset check [--staged | --diff <ref> | <paths...>] [options]",
          "Options:",
          "  --staged             Inspect actual Git index stage-0 blobs (respects .gitattributes and Chinese/special paths)",
          "  --diff <ref>         Inspect files changed relative to <ref>",
          "  --encoding <enc>     Default policy encoding when no .pi-charset.json exists",
          "  --eol <CRLF|LF>      Expected line ending style for --strict-eol when no .pi-charset.json exists",
          "  --prefer-legacy      Prefer --encoding over BOM-less UTF-8 when bytes satisfy both",
          "  --strict-eol         Fail when a file's EOL disagrees with configured/CLI EOL",
          "  --json               Emit machine-readable JSON output",
        ].join("\n"),
      );
      process.exit(0);
    } else if (!a.startsWith("-")) targets.push(path.resolve(cwd, a));
    else failArg(`Unknown option for check: ${a}`);
  }

  let items = [];
  let baseDir = cwd;
  let stagedAttrs = new Map();
  const violations = [];
  if (staged) {
    try {
      const res = gitStagedBlobs(cwd);
      baseDir = res.topLevel;
      items = res.items;
      stagedAttrs = gitAttributesFor(res.topLevel, items.map((it) => it.relPath));
    } catch (e) {
      console.error(`[pi-charset check] Failed to read staged files from Git: ${e.message}`);
      process.exit(2);
    }
  } else if (diffRef) {
    try {
      const res = gitDiffFiles(cwd, diffRef);
      baseDir = res.topLevel;
      items = res.items.filter((it) => fs.existsSync(it.absPath));
    } catch (e) {
      console.error(`[pi-charset check] Failed to read git diff "${diffRef}": ${e.message}`);
      process.exit(2);
    }
  } else {
    const roots = targets.length ? targets : [cwd];
    const files = [];
    const readErrors = [];
    for (const r of roots) collectFiles(r, files, readErrors);
    baseDir = targets.length === 1 && fs.existsSync(targets[0]) && fs.statSync(targets[0]).isDirectory() ? targets[0] : cwd;
    items = files.map((absPath) => ({ absPath, relPath: path.relative(baseDir, absPath).replace(/\\/g, "/") }));
    for (const errItem of readErrors) {
      violations.push({
        file: path.relative(baseDir, errItem.absPath).replace(/\\/g, "/") || errItem.absPath,
        code: "READ_FAILED",
        unchecked: true,
        message: `Unchecked path: failed to inspect/read (${errItem.error?.message ?? String(errItem.error)})`,
      });
    }
  }

  let checked = 0;
  for (const item of items) {
    const abs = item.absPath;
    if (path.basename(abs) === CONFIG_NAME) continue;

    // Inspect raw .pi-charset.json syntax errors explicitly as INVALID_CONFIG violations.
    const found = await core.findNearestConfig(path.dirname(abs));
    const baseRule = found
      ? core.resolveFileRule(abs, found)
      : {
          configDir: path.dirname(abs),
          sourceEncoding: cliEncoding ?? "UTF-8",
          writeEncoding: cliEncoding ?? "UTF-8",
          writeIntent: null,
          readStrategy: "auto",
          unmappable: "error",
          verifyWrite: true,
          protectUtf8: true,
          preferSourceOverUtf8: cliPreferLegacy,
          autoCandidates: [...core.DEFAULT_AUTO_CANDIDATES],
          force: false,
          matchedPattern: null,
          newFileLineEnding: cliEol,
          autoCommit: false,
          hashlines: false,
          warnings: [],
        };
    const enforcePolicy = Boolean(found || cliEncoding);

    let buf;
    try {
      buf = staged && item.oid
        ? gitBuffer(item.topLevel, ["cat-file", "blob", item.oid])
        : fs.readFileSync(abs);
    } catch (e) {
      violations.push({
        file: item.relPath,
        code: "READ_FAILED",
        unchecked: true,
        message: `Unchecked file: failed to read ${staged ? "staged blob" : "file"} (${e?.message ?? String(e)})`,
      });
      continue;
    }

    const attr = staged ? stagedAttrs.get(item.relPath) : null;
    const hasGitWorkingTreeEnc = attr && attr.workingTreeEncoding !== "unspecified" && attr.workingTreeEncoding !== "unset";
    const gitNormalizesIndexToLf =
      attr &&
      (attr.eol === "lf" ||
        attr.eol === "crlf" ||
        attr.text === "set" ||
        attr.text === "auto" ||
        (attr.text === "unspecified" && attr.autocrlf));

    // When Git's working-tree-encoding is active on a staged blob, Git stores UTF-8 in the index intentionally.
    const classifyCtx = hasGitWorkingTreeEnc
      ? { sourceEncoding: "UTF-8", autoCandidates: baseRule.autoCandidates, force: false, preferSourceOverUtf8: false }
      : {
          sourceEncoding: baseRule.sourceEncoding,
          autoCandidates: baseRule.autoCandidates,
          force: baseRule.force,
          preferSourceOverUtf8: baseRule.preferSourceOverUtf8,
        };
    const v = core.classifyBuffer(buf, classifyCtx);
    if (v.kind === "binary") continue;
    checked++;
    const rel = item.relPath || path.relative(baseDir, abs).replace(/\\/g, "/");
    const eol = core.detectLineEndingKind(buf, v.encoding);

    if (v.kind === "unknown") {
      const hasBom = v.bom === true;
      if (!baseRule.force || hasBom) {
        violations.push({ file: rel, code: "UNKNOWN_ENCODING", detail: "Damaged or undecodable non-ASCII bytes" });
        continue;
      }
    }
    if (eol === "MIXED") {
      violations.push({ file: rel, code: "MIXED_EOL", detail: `Mixed CRLF and LF line endings (${v.encoding})` });
    }
    if (strictEol && baseRule.newFileLineEnding && eol !== "NONE" && eol !== "MIXED") {
      // If Git normalizes staged index blobs to LF (text/eol/autocrlf), LF in the staged blob is Git's canonical form.
      const expectedIndexEol = staged && gitNormalizesIndexToLf ? "LF" : baseRule.newFileLineEnding;
      if (eol !== expectedIndexEol) {
        violations.push({
          file: rel,
          code: "EOL_MISMATCH",
          detail: `Expected ${expectedIndexEol}${staged && gitNormalizesIndexToLf ? " (Git index-normalized)" : ""}, found ${eol}`,
        });
      }
    }
    if (enforcePolicy && !hasGitWorkingTreeEnc && buf.length > 0 && v.kind !== "ascii" && !baseRule.force) {
      const utf8Protected =
        baseRule.protectUtf8 &&
        (v.kind === "utf8" || v.kind === "utf8-bom") &&
        baseRule.writeEncoding.toUpperCase() === baseRule.sourceEncoding.toUpperCase();
      if (!utf8Protected && !encodingCompatible(v.encoding, baseRule.writeEncoding, core.normalizeEncoding)) {
        violations.push({ file: rel, code: "ENCODING_MISMATCH", detail: `Found ${v.encoding}, expected ${baseRule.writeEncoding}` });
      }
    }
  }

  if (jsonOut) {
    console.log(JSON.stringify({ ok: violations.length === 0, checked, staged, violations }, null, 2));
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
  let strictEol = false;
  let force = false;
  let preferLegacy = false;
  let encoding = "";
  let eol = "";

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: pi-charset install-hook [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--force]");
      process.exit(0);
    } else if (a === "--strict-eol") strictEol = true;
    else if (a === "--force") force = true;
    else if (a === "--prefer-legacy") preferLegacy = true;
    else if (a === "--encoding") {
      encoding = requireVal(args, a, i).replace(/[^A-Za-z0-9._-]/g, "");
      i++;
    } else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      eol = v;
    } else {
      failArg(`Unknown option for install-hook: ${a}`);
    }
  }

  let resolvedHooks;
  try {
    resolvedHooks = resolveEffectiveHooksDir(cwd);
  } catch {
    console.error("[pi-charset install-hook] Not inside a Git repository.");
    process.exit(1);
  }
  const { hooksDir, customHooksPath } = resolvedHooks;
  fs.mkdirSync(hooksDir, { recursive: true });
  const hookPath = path.join(hooksDir, "pre-commit");
  const MARKER = "# pi-charset-managed-hook";
  if (fs.existsSync(hookPath) && !force) {
    const existing = fs.readFileSync(hookPath, "utf8");
    if (!existing.includes(MARKER)) {
      console.error(
        `[pi-charset install-hook] Refused to overwrite existing custom hook: ${hookPath}\n` +
          `${customHooksPath ? `(Active core.hooksPath=${customHooksPath})\n` : ""}` +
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
  const viaNote = customHooksPath ? ` (active via core.hooksPath=${customHooksPath})` : "";
  console.log(`[pi-charset install-hook] Installed pre-commit encoding gate at ${hookPath}${viaNote}${extraFlags ? ` [${extraFlags.trim()}]` : ""}.`);
  process.exit(0);
}

function runMcpConfig(args) {
  let client = "generic";
  let useLocal = false;
  let versionPin = `pi-charset@${readPackageVersion()}`;
  const serverFlags = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: pi-charset mcp-config [--client codex|antigravity|claude|cursor|windsurf|generic] [options]",
          "Options:",
          "  --client <name>      Target MCP client (codex, antigravity, claude, cursor, windsurf, generic)",
          "  --local              Emit direct `node <path>/pi-charset-mcp.mjs` config (zero npx latency, Windows-safe)",
          "  --cwd <dir>          Pin workspace root passed to pi-charset-mcp",
          "  --encoding <enc>     Pass default --encoding to pi-charset-mcp",
          "  --eol <CRLF|LF>      Pass default --eol to pi-charset-mcp",
          "  --prefer-legacy      Pass --prefer-legacy (use only for legacy-first repos; check mixed UTF-8 files)",
          "  --hashlines          Pass --hashlines",
          "  --auto-commit        Pass --auto-commit",
        ].join("\n"),
      );
      process.exit(0);
    } else if (a === "--client") { client = requireVal(args, a, i).toLowerCase(); i++; }
    else if (a === "--local") useLocal = true;
    else if (a === "--cwd") { serverFlags.push("--cwd", path.resolve(requireVal(args, a, i))); i++; }
    else if (a === "--encoding") { serverFlags.push("--encoding", requireVal(args, a, i)); i++; }
    else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      serverFlags.push("--eol", v);
    } else if (a === "--prefer-legacy" || a === "--hashlines" || a === "--auto-commit") serverFlags.push(a);
    else if (!a.startsWith("-")) client = a.toLowerCase();
    else failArg(`Unknown option for mcp-config: ${a}`);
  }

  const normalizedClient = client === "cursor" || client === "windsurf" ? "antigravity" : client;
  const mcpBinPosix = path.join(HERE, "pi-charset-mcp.mjs").replace(/\\/g, "/");
  const command = useLocal ? "node" : "npx";
  const fullArgs = useLocal ? [mcpBinPosix, ...serverFlags] : ["-y", "-p", versionPin, "pi-charset-mcp", ...serverFlags];
  const cliLine = `${command} ${fullArgs.join(" ")}`;

  const blocks = [];
  if (normalizedClient === "codex" || normalizedClient === "generic") {
    blocks.push([
      "# Codex — one-command CLI install (no .pi-charset.json needed):",
      `codex mcp add pi-charset -- ${cliLine}`,
      "",
      "# Or ~/.codex/config.toml:",
      "[mcp_servers.pi-charset]",
      `command = ${JSON.stringify(command)}`,
      `args = ${JSON.stringify(fullArgs)}`,
      '# Optional (inherit host policy by default): default_tools_approval_mode = "approve"',
      ...(useLocal ? [] : [`# Direct local node alternative: command = "node", args = ${JSON.stringify([mcpBinPosix, ...serverFlags])}`]),
    ].join("\n"));
  }
  if (normalizedClient === "antigravity" || normalizedClient === "generic") {
    blocks.push([
      "// Antigravity / Cursor / Windsurf (no .pi-charset.json needed in repo):",
      JSON.stringify(
        {
          mcpServers: {
            "pi-charset": {
              command,
              args: fullArgs,
            },
          },
        },
        null,
        2,
      ),
    ].join("\n"));
  }
  if (normalizedClient === "claude" || normalizedClient === "generic") {
    blocks.push([
      "# Claude Code CLI (no .pi-charset.json needed):",
      `claude mcp add pi-charset -- ${cliLine}`,
    ].join("\n"));
  }
  if (blocks.length === 0) {
    failArg(`Unknown client "${client}". Use codex | antigravity | cursor | windsurf | claude | generic.`);
  }
  console.log(blocks.join("\n\n"));
  process.exit(0);
}

async function runSetupCmd(args, core) {
  let dryRun = false;
  let uninstall = false;
  let rollback = false;
  let rules = true;
  let jsonOut = false;
  let preferLegacy = false;
  let hashlines = false;
  let autoCommit = false;
  let encoding;
  let eol;
  let clients;
  const ALLOWED_CLIENTS = new Set(["pi", "codex", "agy", "antigravity", "claude", "cursor"]);

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log(
        [
          "Usage: pi-charset setup [options]",
          "Idempotently register permanent absolute node + pi-charset-mcp entrypoints and managed routing rules across detected clients (Codex, Antigravity, Claude, Cursor).",
          "Options:",
          "  --clients <list>     Comma-separated clients (codex,agy,claude,cursor,pi)",
          "  --dry-run            Preview planned changes without writing any files",
          "  --no-rules           Skip installing/updating managed host routing rules (AGENTS.md/CLAUDE.md/GEMINI.md)",
          "  --uninstall          Remove ONLY pi-charset entries & managed rules (preserves third-party MCPs & user rules)",
          "  --rollback           Restore prior pi-charset config & rule snapshots from local backup",
          "  --encoding <enc>     Optional default encoding flag for registered MCP servers",
          "  --eol <CRLF|LF>      Optional default new-file EOL flag",
          "  --prefer-legacy      Pass --prefer-legacy to registered MCP servers",
          "  --hashlines          Pass --hashlines to registered MCP servers",
          "  --auto-commit        Pass --auto-commit to registered MCP servers",
          "  --json               Emit machine-readable JSON summary",
        ].join("\n"),
      );
      process.exit(0);
    } else if (a === "--dry-run") dryRun = true;
    else if (a === "--no-rules") rules = false;
    else if (a === "--uninstall") uninstall = true;
    else if (a === "--rollback") rollback = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--prefer-legacy") preferLegacy = true;
    else if (a === "--hashlines") hashlines = true;
    else if (a === "--auto-commit") autoCommit = true;
    else if (a === "--encoding") { encoding = requireVal(args, a, i); i++; }
    else if (a === "--eol") {
      const v = requireVal(args, a, i).toUpperCase();
      i++;
      if (v !== "CRLF" && v !== "LF") failArg(`Invalid --eol "${v}". Expected CRLF or LF.`);
      eol = v;
    } else if (a === "--clients") {
      const raw = requireVal(args, a, i).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      i++;
      for (const c of raw) {
        if (!ALLOWED_CLIENTS.has(c)) failArg(`Unknown client "${c}". Use pi, codex, agy, claude, or cursor.`);
      }
      clients = [...new Set(raw.map((c) => (c === "antigravity" ? "agy" : c)))];
    } else {
      failArg(`Unknown option for setup: ${a}`);
    }
  }

  const mcpEntryPath = path.join(HERE, "pi-charset-mcp.mjs");
  const nativeBinPath = core.resolveNativeMcpBinary(ROOT);
  const out = core.runSetup({
    clients,
    dryRun,
    uninstall,
    rollback,
    rules,
    encoding,
    eol,
    preferLegacy,
    hashlines,
    autoCommit,
    mcpEntryPath,
    nativeBinPath,
  });

  if (jsonOut) {
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }

  console.log(`pi-charset setup (v${core.PLUGIN_VERSION}, Node ${out.node.current})`);
  if (out.results.length === 0) {
    console.log("  No supported MCP client config directories auto-detected.");
    console.log("  Pass --clients codex,agy,claude,cursor to register explicitly.");
  } else {
    for (const r of out.results) {
      console.log(`  ${r.label.padEnd(18)} ${r.status.padEnd(19)} (${r.action}) — ${r.detail}`);
    }
  }
  if (Array.isArray(out.ruleResults) && out.ruleResults.length > 0) {
    for (const rr of out.ruleResults) {
      console.log(`  ${`Rules (${rr.client})`.padEnd(18)} ${rr.action.padEnd(19)} — ${rr.detail}`);
    }
  }
  if (out.smoke) {
    console.log(`  ${"GBK self-test".padEnd(18)} ${out.smoke.ok ? "verified" : "FAILED"} — ${out.smoke.detail}`);
  }
  console.log(`  ${"Protection".padEnd(18)} MCP + managed host routing rules; hard enforcement requires host hooks or pre-commit gate`);
  console.log(`  ${"Diagnostics".padEnd(18)} local only; no upload`);
  process.exit(out.ok ? 0 : 1);
}

function detectProjectMcpShadowing(workspaceDir) {
  const roots = [path.resolve(workspaceDir)];
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: workspaceDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (top) {
      const absTop = path.resolve(top);
      if (!roots.some((r) => r.toLowerCase() === absTop.toLowerCase())) roots.push(absTop);
    }
  } catch { /* not a git repo */ }

  const candidates = [];
  for (const root of roots) {
    candidates.push(
      { client: "agy", path: path.join(root, ".agents", "mcp_config.json") },
      { client: "agy", path: path.join(root, ".agents", "config", "mcp_config.json") },
    );
  }

  const findings = [];
  for (const c of candidates) {
    if (!fs.existsSync(c.path)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(c.path, "utf8"));
      const servers = parsed && typeof parsed === "object" ? parsed.mcpServers : null;
      if (servers && typeof servers === "object" && Object.prototype.hasOwnProperty.call(servers, "pi-charset")) {
        findings.push({
          client: c.client,
          path: c.path,
          shadowsGlobal: true,
          detail: 'Defines mcpServers["pi-charset"], which shadows user-level AGY mcp_config.json.',
        });
      }
    } catch (e) {
      findings.push({
        client: c.client,
        path: c.path,
        shadowsGlobal: false,
        parseError: e instanceof Error ? e.message : String(e),
        detail: "Project .agents MCP config exists but could not be parsed as JSON.",
      });
    }
  }
  return findings;
}

function buildHookConfigTemplate(client) {
  const c = (client || "").toLowerCase();
  if (c === "codex") {
    return {
      client: "codex",
      readOnlyReference: true,
      targetFile: ".codex/hooks.json (or ~/.codex/hooks.json)",
      officialBoundaries: [
        "Codex hooks only run in trusted projects; pi-charset never alters Codex trust state or overwrites user hooks.",
        "External Node hook commands incur ~80ms+ process startup; keep hooks scoped to write/commit boundaries rather than every read.",
        "Pair with `pi-charset install-hook` so Git pre-commit enforces fail-closed encoding/EOL checks on staged blobs.",
      ],
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "Bash",
              hooks: [
                {
                  type: "command",
                  command: "pi-charset check --staged --json",
                },
              ],
            },
          ],
        },
      },
    };
  }
  if (c === "claude") {
    return {
      client: "claude",
      readOnlyReference: true,
      targetFile: ".claude/settings.json (or ~/.claude/settings.json)",
      officialBoundaries: [
        "Claude Code PreToolUse hooks exit 2 (or return permissionDecision: 'deny') to block native Edit/Write/MultiEdit calls; confirm failure-mode flags (`onFailure`) against your installed Claude Code version.",
        "This starter guard checks full-file bytes for invalid UTF-8, UTF-8/UTF-16 BOM, or CRLF; pure-ASCII files in legacy repos still rely on MCP tools and `pi-charset install-hook`.",
        "External Node hook commands incur ~80ms+ process startup; never forge expectedVersion by reading live disk inside a hook.",
      ],
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "Write|Edit|MultiEdit",
              hooks: [
                {
                  type: "command",
                  command:
                    'node -e "const fs=require(\'fs\');const d=JSON.parse(fs.readFileSync(0,\'utf8\'));const p=d.tool_input?.file_path||d.tool_input?.path;if(p&&fs.existsSync(p)){const b=fs.readFileSync(p);const hasBom=(b.length>=3&&b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)||(b.length>=2&&((b[0]===0xff&&b[1]===0xfe)||(b[0]===0xfe&&b[1]===0xff)));const hasCrlf=b.includes(0x0d);const badUtf8=b.some(x=>x>0x7f)&&Buffer.from(b.toString(\'utf8\'),\'utf8\').compare(b)!==0;if(hasBom||hasCrlf||badUtf8){console.error(\'[pi-charset] Non-UTF-8/BOM/CRLF file detected; use charset_read / charset_edit / charset_write MCP tools.\');process.exit(2);}}"',
                },
              ],
            },
          ],
        },
      },
    };
  }
  if (c === "agy" || c === "antigravity") {
    return {
      client: "agy",
      readOnlyReference: true,
      targetFile: ".agents/hooks.json (project) or ~/.gemini/antigravity/settings.json (user)",
      officialBoundaries: [
        "Project-level .agents/mcp_config.json or .agents/config/mcp_config.json shallowly overrides user-level mcpServers['pi-charset']; run `pi-charset doctor` to detect shadowing.",
        "This starter guard checks full-file bytes for invalid UTF-8, UTF-8/UTF-16 BOM, or CRLF; pure-ASCII files in legacy repos still rely on MCP tools and `pi-charset install-hook`.",
        "Antigravity command hooks spawn an external process per trigger (~80ms+ for Node); keep hooks focused on non-UTF-8 write guards or commit gates.",
        "Only 3 core MCP tools (charset_read, charset_edit, charset_grep) set antigravity/alwaysLoad: true; all 7 tools remain stably discoverable.",
      ],
      snippet: {
        hooks: {
          PreToolUse: [
            {
              matcher: "write_to_file|replace_file_content|multi_replace_file_content",
              hooks: [
                {
                  type: "command",
                  command:
                    'node -e "const fs=require(\'fs\');const d=JSON.parse(fs.readFileSync(0,\'utf8\'));const p=d.tool_input?.TargetFile||d.tool_input?.path;if(p&&fs.existsSync(p)){const b=fs.readFileSync(p);const hasBom=(b.length>=3&&b[0]===0xef&&b[1]===0xbb&&b[2]===0xbf)||(b.length>=2&&((b[0]===0xff&&b[1]===0xfe)||(b[0]===0xfe&&b[1]===0xff)));const hasCrlf=b.includes(0x0d);const badUtf8=b.some(x=>x>0x7f)&&Buffer.from(b.toString(\'utf8\'),\'utf8\').compare(b)!==0;if(hasBom||hasCrlf||badUtf8){console.error(\'[pi-charset] Non-UTF-8/BOM/CRLF file detected; use charset_read / charset_edit / charset_write MCP tools.\');process.exit(2);}}"',
                },
              ],
            },
          ],
        },
      },
    };
  }
  return null;
}

function runHookConfig(args) {
  let client = "";
  let jsonOut = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: pi-charset hook-config --client <codex|claude|agy> [--json]");
      process.exit(0);
    } else if (a === "--client") {
      client = requireVal(args, a, i);
      i++;
    } else if (a === "--json") jsonOut = true;
    else failArg(`Unknown option for hook-config: ${a}`);
  }
  if (!client) failArg("Missing required --client <codex|claude|agy>.");
  const tpl = buildHookConfigTemplate(client);
  if (!tpl) failArg(`Unsupported --client "${client}". Expected codex, claude, or agy.`);
  if (jsonOut) {
    console.log(JSON.stringify(tpl, null, 2));
    process.exit(0);
  }
  console.log([
    `# pi-charset read-only host hook reference (${tpl.client})`,
    `# Target file: ${tpl.targetFile}`,
    `# NOTE: This command does NOT modify any host config file.`,
    ...tpl.officialBoundaries.map((b) => `# - ${b}`),
    "",
    JSON.stringify(tpl.snippet, null, 2),
  ].join("\n"));
  process.exit(0);
}

async function runDoctor(args, core) {
  let jsonOut = false;
  let fix = false;
  let targetArg = ".";
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") {
      console.log("Usage: pi-charset doctor [dir] [--json] [--fix]");
      process.exit(0);
    } else if (a === "--json") jsonOut = true;
    else if (a === "--fix") fix = true;
    else if (!a.startsWith("-")) targetArg = a;
    else failArg(`Unknown option for doctor: ${a}`);
  }

  const targetDir = path.resolve(process.cwd(), targetArg);
  const nodeReq = core.checkNodeRequirement();
  const mcpEntryPath = path.join(HERE, "pi-charset-mcp.mjs");
  const nativeBinPath = core.resolveNativeMcpBinary(ROOT);
  let repaired = [];
  if (fix) {
    repaired = core.repairDegradedRegistrations({ mcpEntryPath, nativeBinPath });
  }
  const found = await core.findNearestConfig(targetDir);
  const rg = await core.findRgAsync();
  const hints = core.detectProjectHints(found?.configDir ?? targetDir);
  const clients = core.inspectClients();
  const hostRules = core.inspectHostRules();
  const smoke = nativeBinPath ? core.verifyMcpSmoke(nativeBinPath, null) : core.verifyMcpSmoke(process.execPath, mcpEntryPath);
  const recorder = core.getIncidentRecorder("generic");
  const incidents = await recorder.list();

  let gitHook = { inGitRepo: false, hooksDir: null, customHooksPath: null, preCommitState: "not_applicable" };
  try {
    const { hooksDir, customHooksPath } = resolveEffectiveHooksDir(targetDir);
    const hookFile = path.join(hooksDir, "pre-commit");
    const preCommitState = fs.existsSync(hookFile)
      ? (fs.readFileSync(hookFile, "utf8").includes("# pi-charset-managed-hook") ? "enforced_managed" : "custom_hook")
      : "not_installed";
    gitHook = { inGitRepo: true, hooksDir, customHooksPath, preCommitState };
  } catch { /* not a git repo */ }

  const projectShadowing = detectProjectMcpShadowing(targetDir);
  const registeredClients = clients.filter((c) => c.status === "registered").map((c) => c.id);
  const applicableRules = hostRules.filter((r) => r.status !== "not_applicable" && r.status !== "native");
  const missingRuleClients = [...new Set(applicableRules.filter((r) => r.status !== "installed").map((r) => r.client))];
  const hostRulesInstalled = applicableRules.length > 0 ? missingRuleClients.length === 0 : hostRules.some((r) => r.status === "native");
  const protectionLayers = {
    mcpRegistered: registeredClients.length > 0,
    mcpRegisteredClients: registeredClients,
    mcpHandshakeVerified: smoke.ok,
    hostRulesInstalled,
    hostRulesMissingClients: missingRuleClients,
    gitPreCommitEnforced: gitHook.preCommitState === "enforced_managed",
    nativeToolGuard: "not_enforced_by_mcp",
    nativeToolGuardNote:
      "MCP registration, handshake verification, and host routing rules guide agents to pi-charset but do not hard-intercept host native tools; use host hooks (`pi-charset hook-config --client <codex|claude|agy>`) and/or `pi-charset install-hook`.",
  };

  const payload = {
    version: core.PLUGIN_VERSION,
    node: nodeReq.current,
    nodeSupported: nodeReq.ok,
    runtimeMode: core.runtimeMode,
    mcpEngine: nativeBinPath ? "rust-native" : "node",
    nativeBinary: nativeBinPath,
    workspace: targetDir,
    config: found ? (found.configPath ?? path.join(found.configDir, CONFIG_NAME)) : null,
    ripgrep: rg,
    gitHook,
    projectHints: hints,
    projectShadowing,
    hostRules,
    mcpSmoke: smoke,
    clients: clients.map((c) => ({
      ...c,
      status: c.status === "registered" && smoke.ok ? "handshake_verified" : c.status,
    })),
    repaired,
    diagnostics: {
      enabled: recorder.enabled,
      stateRoot: recorder.root,
      incidentCount: incidents.length,
      networkUpload: false,
    },
    protectionLayers,
    protectionSummary:
      gitHook.preCommitState === "enforced_managed"
        ? (hostRulesInstalled
            ? "MCP registered + host routing rules installed + Git pre-commit staged-blob gate active"
            : `MCP registered + Git pre-commit active, but host routing rules missing for [${missingRuleClients.join(", ")}] (run \`pi-charset setup\`)`)
        : (hostRulesInstalled
            ? "MCP + host routing rules installed (native host tools still require host hooks or `pi-charset install-hook`)"
            : `MCP only — host routing rules missing for [${missingRuleClients.join(", ")}] (run \`pi-charset setup\` so Codex/Claude/AGY route file ops to pi-charset)`),
  };

  if (jsonOut) {
    console.log(JSON.stringify(payload, null, 2));
    process.exit(nodeReq.ok && smoke.ok ? 0 : 1);
  }

  console.log(
    [
      `pi-charset v${payload.version} (Node ${payload.node} [${payload.nodeSupported ? "OK" : `requires ${nodeReq.required}`}], runtime=${payload.runtimeMode})`,
      `Workspace:   ${payload.workspace}`,
      `Config:      ${payload.config ?? "zero-config adaptive mode"}`,
      `ripgrep:     ${payload.ripgrep ?? "NOT FOUND (grep will fail or fall back)"}`,
      `MCP smoke:   ${smoke.ok ? `OK — ${smoke.detail}` : `FAILED — ${smoke.detail}`}`,
      `Git hook:    ${gitHook.inGitRepo ? `${gitHook.hooksDir}${gitHook.customHooksPath ? ` (core.hooksPath=${gitHook.customHooksPath})` : ""} [${gitHook.preCommitState}]` : "not a git repository"}`,
      ...(projectShadowing.length
        ? [
            `Shadowing:   WARNING — ${projectShadowing.length} project .agents MCP config(s) detected:`,
            ...projectShadowing.map((s) => `  - [${s.client}] ${s.path} — ${s.detail}`),
          ]
        : []),
      `Clients:`,
      ...payload.clients.map((c) => `  - ${c.label.padEnd(16)} ${c.status.padEnd(19)} ${c.detail}`),
      ...(hostRules.length
        ? [
            `Host rules:`,
            ...hostRules.map((r) => `  - ${r.client.padEnd(16)} ${r.status.padEnd(19)} ${r.path} (${r.detail})`),
          ]
        : []),
      ...(repaired.length ? [`Repaired:`, ...repaired.map((r) => `  - ${r.label}: ${r.action} (${r.detail})`)] : []),
      `Diagnostics: ${payload.diagnostics.enabled ? `local only (${payload.diagnostics.incidentCount} record(s) at ${payload.diagnostics.stateRoot})` : "disabled"}`,
      `Layers:      mcpRegistered=${protectionLayers.mcpRegistered} | mcpHandshake=${protectionLayers.mcpHandshakeVerified} | hostRules=${protectionLayers.hostRulesInstalled} | gitPreCommit=${protectionLayers.gitPreCommitEnforced} | nativeToolGuard=${protectionLayers.nativeToolGuard}`,
      `Protection:  ${payload.protectionSummary}`,
      `Hints:       ${hints.length ? hints.map((h) => `${h.source}(${h.detail})`).join("; ") : "none"}`,
    ].join("\n"),
  );
  process.exit(nodeReq.ok && smoke.ok ? 0 : 1);
}

async function runFeedbackCmd(args, core) {
  const [sub = "help", arg] = args;
  const recorder = core.getIncidentRecorder("generic");
  if (sub === "list") {
    console.log(JSON.stringify(await recorder.list(), null, 2));
    process.exit(0);
  }
  if (sub === "preview" || sub === "issue-url") {
    if (!/^[a-f0-9]{32}$/.test(arg ?? "")) {
      failArg(`Usage: pi-charset feedback ${sub} <32-hex-fingerprint>`);
    }
    const item = (await recorder.list()).find((x) => x.report.fingerprint === arg);
    if (!item) {
      console.error(`[pi-charset feedback] No matching local diagnostic for fingerprint ${arg}.`);
      process.exit(1);
    }
    if (sub === "preview") {
      const draft = core.issueDraft(item.report);
      console.log(`# ${draft.title}\n\n${draft.body}`);
    } else {
      console.log(core.buildIssueUrl(item.report));
    }
    process.exit(0);
  }
  if (sub === "prune") {
    await recorder.prune();
    console.log("[pi-charset feedback] Expired diagnostic records pruned (local only).");
    process.exit(0);
  }
  if (sub === "clear") {
    const n = await recorder.clear();
    console.log(`[pi-charset feedback] Cleared ${n} local diagnostic record(s).`);
    process.exit(0);
  }
  console.log(
    [
      "Usage: pi-charset feedback <list | preview <fingerprint> | issue-url <fingerprint> | prune | clear>",
      "Local only — never sends network requests, opens browsers, or includes source code/paths/secrets.",
    ].join("\n"),
  );
  process.exit(sub === "help" || sub === "--help" || sub === "-h" ? 0 : 2);
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log([
    `pi-charset v${readPackageVersion()} — encoding governance, one-command setup, pre-commit hook, doctor & local diagnostics`,
    "Usage:",
    "  pi-charset setup [--clients codex,agy,claude,cursor] [--no-rules] [--dry-run] [--uninstall] [--rollback] [--json]",
    "  pi-charset doctor [dir] [--json] [--fix]",
    "  pi-charset check [--staged | --diff <ref> | <paths...>] [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--json]",
    "  pi-charset install-hook [--encoding <enc>] [--eol CRLF|LF] [--prefer-legacy] [--strict-eol] [--force]",
    "  pi-charset hook-config --client <codex|claude|agy> [--json]",
    "  pi-charset mcp-config [--client codex|antigravity|cursor|windsurf|claude|generic] [--local] [--cwd <dir>] [...]",
    "  pi-charset feedback <list | preview <fp> | issue-url <fp> | prune | clear>",
    "  pi-charset explain <file>",
    "  pi-charset scan [dir] [--init [--force]] [--dry-run] [--damaged] [--list-unknown]",
    "  pi-charset hints [dir]",
    "  pi-charset --version",
  ].join("\n"));
  process.exit(0);
}
if (cmd === "--version" || cmd === "-v") {
  console.log(readPackageVersion());
  process.exit(0);
}

if (cmd === "install-hook") runInstallHook(rest);
else if (cmd === "hook-config") runHookConfig(rest);
else if (cmd === "mcp-config") runMcpConfig(rest);
else if (cmd === "scan") {
  try {
    execFileSync(process.execPath, [SCANNER, ...rest], { stdio: "inherit" });
  } catch (e) {
    process.exit(e.status ?? 1);
  }
} else if (cmd === "setup") {
  const core = await loadCore();
  await runSetupCmd(rest, core);
} else if (cmd === "check") {
  const core = await loadCore();
  await runCheck(rest, core);
} else if (cmd === "doctor") {
  const core = await loadCore();
  await runDoctor(rest, core);
} else if (cmd === "feedback") {
  const core = await loadCore();
  await runFeedbackCmd(rest, core);
} else if (cmd === "explain") {
  if (rest.includes("--help") || rest.includes("-h") || rest.length === 0) {
    console.log("Usage: pi-charset explain <file>");
    process.exit(rest.length === 0 ? 2 : 0);
  }
  const core = await loadCore();
  const target = path.resolve(process.cwd(), rest[0]);
  const res = await core.explainFileEncoding(target, process.cwd());
  console.log(res.text);
  process.exit(res.ok ? 0 : 1);
} else if (cmd === "hints") {
  const core = await loadCore();
  const hints = core.detectProjectHints(path.resolve(process.cwd(), rest[0] || "."));
  console.log(hints.length ? hints.map((h) => `${h.source}: ${h.detail}`).join("\n") : "No .editorconfig / .gitattributes / pom.xml / CMakeLists.txt encoding hints found.");
} else {
  failArg(`Unknown subcommand "${cmd}". Run "pi-charset --help".`);
}
