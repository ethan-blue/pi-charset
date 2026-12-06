#!/usr/bin/env node
// pi-charset team CI & pre-commit gate CLI:
// - `pi-charset check [--staged | --diff <ref> | <paths...>] [--strict-eol] [--json]`
// - `pi-charset scan [scan-encoding.mjs args...]`
// - `pi-charset hints [dir]`
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import micromatch from "micromatch";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCANNER = path.join(HERE, "scan-encoding.mjs");
const CONFIG_NAME = ".pi-charset.json";
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", "dist", "build", "target", ".next", "out"]);
const DEFAULT_CANDIDATES = ["GB18030", "GBK", "GB2312", "Big5", "Shift_JIS", "EUC-KR", "EUC-JP"];

function stripJsonComments(text) {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\" && n !== undefined) { out += n; i++; }
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === "/" && n === "/") { while (i < text.length && text[i] !== "\n") i++; i--; continue; }
    if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

function normEnc(raw) {
  const s = String(raw || "UTF-8").trim().toUpperCase().replace(/_/g, "-");
  const map = { UTF8: "UTF-8", CP936: "GBK", MS936: "GBK", CP950: "Big5", BIG5: "Big5", SJIS: "Shift_JIS", CP932: "Shift_JIS", "SHIFT-JIS": "Shift_JIS", CP949: "EUC-KR", LATIN1: "ISO-8859-1" };
  return map[s] ?? String(raw).trim();
}

function findConfig(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    const p = path.join(cur, CONFIG_NAME);
    if (fs.existsSync(p)) {
      try {
        return { configDir: cur, configPath: p, config: JSON.parse(stripJsonComments(fs.readFileSync(p, "utf8"))) };
      } catch (e) {
        return { configDir: cur, configPath: p, config: null, parseError: e.message };
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function scoreSpecificity(pattern) {
  return pattern.split("/").reduce((s, seg) => s + (seg === "**" ? 1 : seg === "*" ? 2 : /[*?]/.test(seg) ? 5 : 10), 0);
}

function ruleForFile(absPath, found) {
  if (!found?.config) return { sourceEncoding: "UTF-8", writeEncoding: "UTF-8", protectUtf8: true, force: false, newFileLineEnding: null, autoCandidates: DEFAULT_CANDIDATES };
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
    force: best?.force === true,
    newFileLineEnding: best?.newFileLineEnding ?? cfg.newFileLineEnding ?? null,
    autoCandidates: best?.autoCandidates ?? cfg.autoCandidates ?? DEFAULT_CANDIDATES,
  };
}

function isStrictUtf8(buf) {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function detectEol(buf, isUtf16Le, isUtf16Be) {
  if (isUtf16Le || isUtf16Be) {
    let hasCrlf = false, hasLf = false, prevCr = false;
    const start = buf.length >= 2 && ((isUtf16Le && buf[0] === 0xff && buf[1] === 0xfe) || (isUtf16Be && buf[0] === 0xfe && buf[1] === 0xff)) ? 2 : 0;
    for (let i = start; i + 1 < buf.length; i += 2) {
      const cu = isUtf16Le ? (buf[i] | (buf[i + 1] << 8)) : ((buf[i] << 8) | buf[i + 1]);
      if (cu === 0x0a) { if (prevCr) hasCrlf = true; else hasLf = true; if (hasCrlf && hasLf) return "MIXED"; prevCr = false; }
      else prevCr = cu === 0x0d;
    }
    return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
  }
  let hasCrlf = false, hasLf = false;
  for (let p = buf.indexOf(0x0a); p !== -1; p = buf.indexOf(0x0a, p + 1)) {
    if (p > 0 && buf[p - 1] === 0x0d) hasCrlf = true;
    else hasLf = true;
    if (hasCrlf && hasLf) return "MIXED";
  }
  return hasCrlf ? "CRLF" : hasLf ? "LF" : "NONE";
}

function classifyRaw(buf, rule) {
  if (buf.length === 0) return { kind: "ascii", encoding: "UTF-8", eol: "NONE" };
  if (buf.length >= 4 && ((buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00) || (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff))) {
    return { kind: "binary", encoding: "BINARY", eol: "NONE" };
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    if (!isStrictUtf8(buf.subarray(3))) return { kind: "unknown", encoding: "UNKNOWN", eol: "NONE" };
    return { kind: "utf8-bom", encoding: "UTF-8", eol: detectEol(buf, false, false) };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    if (buf.length % 2 !== 0) return { kind: "unknown", encoding: "UNKNOWN", eol: "NONE" };
    return { kind: "utf16le", encoding: "UTF-16LE", eol: detectEol(buf, true, false) };
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    if (buf.length % 2 !== 0) return { kind: "unknown", encoding: "UNKNOWN", eol: "NONE" };
    return { kind: "utf16be", encoding: "UTF-16BE", eol: detectEol(buf, false, true) };
  }
  if (buf.includes(0x00)) return { kind: "binary", encoding: "BINARY", eol: "NONE" };
  let ascii = true;
  for (let i = 0; i < buf.length; i++) if (buf[i] >= 0x80) { ascii = false; break; }
  const eol = detectEol(buf, false, false);
  if (ascii) return { kind: "ascii", encoding: "UTF-8", eol };
  if (rule.force) return { kind: "config", encoding: rule.sourceEncoding, eol };
  if (isStrictUtf8(buf)) return { kind: "utf8", encoding: "UTF-8", eol };
  const order = [rule.sourceEncoding, ...rule.autoCandidates].filter((e, idx, arr) => e && e.toUpperCase() !== "UTF-8" && arr.indexOf(e) === idx);
  for (const enc of order) {
    try {
      const dec = iconv.decode(buf, enc, { stripBOM: false });
      if (!dec.includes("\ufffd") && iconv.encode(dec, enc).equals(buf)) {
        return { kind: "cjk", encoding: normEnc(enc), eol };
      }
    } catch { /* next */ }
  }
  return { kind: "unknown", encoding: "UNKNOWN", eol };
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

function printHints(dir) {
  const found = [];
  const check = (name, fn) => {
    const p = path.join(dir, name);
    if (!fs.existsSync(p)) return;
    const res = fn(fs.readFileSync(p, "utf8"));
    if (res) found.push(`${name}: ${res}`);
  };
  check(".editorconfig", (s) => [(/^\s*charset\s*=\s*([^\s#;]+)/im.exec(s)?.[0] ?? "").trim(), (/^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(s)?.[0] ?? "").trim()].filter(Boolean).join(", "));
  check(".gitattributes", (s) => [/working-tree-encoding=[^\s#]+/i.exec(s)?.[0], /\beol=(?:crlf|lf)\b/i.exec(s)?.[0]].filter(Boolean).join(", "));
  check("pom.xml", (s) => /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(s)?.[1] ?? "");
  check("CMakeLists.txt", (s) => /(?:\/source-charset:|-finput-charset=)[A-Za-z0-9._-]+/i.exec(s)?.[0] ?? "");
  console.log(found.length ? found.join("\n") : "No .editorconfig / .gitattributes / pom.xml / CMakeLists.txt encoding hints found.");
}

function runCheck(args) {
  const cwd = process.cwd();
  let staged = false;
  let diffRef = null;
  let strictEol = false;
  let jsonOut = false;
  const targets = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--staged") staged = true;
    else if (a === "--diff" && i + 1 < args.length) diffRef = args[++i];
    else if (a === "--strict-eol") strictEol = true;
    else if (a === "--json") jsonOut = true;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: pi-charset check [--staged | --diff <ref> | <paths...>] [--strict-eol] [--json]");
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
    const rule = ruleForFile(abs, found);
    let buf;
    try { buf = fs.readFileSync(abs); } catch { continue; }
    const v = classifyRaw(buf, rule);
    if (v.kind === "binary") continue;
    checked++;
    const rel = path.relative(baseDir, abs).replace(/\\/g, "/");

    if (v.kind === "unknown") {
      violations.push({ file: rel, code: "UNKNOWN_ENCODING", detail: "Damaged or undecodable non-ASCII bytes" });
      continue;
    }
    if (v.eol === "MIXED") {
      violations.push({ file: rel, code: "MIXED_EOL", detail: `Mixed CRLF and LF line endings (${v.encoding})` });
    }
    if (strictEol && rule.newFileLineEnding && v.eol !== "NONE" && v.eol !== "MIXED" && v.eol !== rule.newFileLineEnding) {
      violations.push({ file: rel, code: "EOL_MISMATCH", detail: `Expected ${rule.newFileLineEnding}, found ${v.eol}` });
    }
    if (found && v.kind !== "ascii") {
      const utf8Protected = rule.protectUtf8 && (v.kind === "utf8" || v.kind === "utf8-bom") && rule.writeEncoding.toUpperCase() === rule.sourceEncoding.toUpperCase();
      if (!utf8Protected && !encodingCompatible(v.encoding, rule.writeEncoding)) {
        violations.push({ file: rel, code: "ENCODING_MISMATCH", detail: `Found ${v.encoding}, expected ${rule.writeEncoding}` });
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

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log([
    "pi-charset CLI — encoding governance & CI gate",
    "  pi-charset check [--staged | --diff <ref> | <paths...>] [--strict-eol] [--json]",
    "  pi-charset scan [dir] [--init [--force]] [--dry-run] [--damaged] [--list-unknown]",
    "  pi-charset hints [dir]",
  ].join("\n"));
  process.exit(0);
}
if (cmd === "check") runCheck(rest);
else if (cmd === "scan") {
  try {
    execFileSync(process.execPath, [SCANNER, ...rest], { stdio: "inherit" });
  } catch (e) {
    process.exit(e.status ?? 1);
  }
} else if (cmd === "hints") {
  printHints(path.resolve(process.cwd(), rest[0] || "."));
} else {
  console.error(`Unknown subcommand "${cmd}". Run "pi-charset --help".`);
  process.exit(2);
}
