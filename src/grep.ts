// Multi-encoding ripgrep wrapper:
// - Runs per-encoding ripgrep passes (UTF-8 + GB18030 in zero-config mode for non-ASCII patterns, or all configured encodings when .pi-charset.json is present).
// - Verifies matches against each file's classified encoding and deduplicates by file:line.
import { spawn, spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import {
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
  type AgentToolResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { findNearestConfig, resolveFileRule, type FoundConfig } from "./config";
import { classifyFileCached } from "./encoding/classify";
import { decodeToUtf8, isSingleByteEncoding, isStatefulEncoding, normalizeEncoding } from "./encoding/converter";

export const grepSchema = Type.Object({
  pattern: Type.String({ description: "Regex (or literal when literal=true) pattern to search for" }),
  path: Type.Optional(Type.String({ description: "Directory or file to search (default: cwd)" })),
  glob: Type.Optional(Type.String({ description: "Glob to filter files, e.g. *.py" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search" })),
  literal: Type.Optional(Type.Boolean({ description: "Treat pattern as a literal string" })),
  context: Type.Optional(Type.Number({ description: "Lines of context before and after each match" })),
  limit: Type.Optional(Type.Number({ description: "Max total matches to return" })),
});

export type GrepInput = Static<typeof grepSchema>;

const DEFAULT_EXCLUDE_DIRS = [".git", ".svn", ".hg", "node_modules"];
const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;

let _rgCache: string | null | undefined;

function tryRg(cmd: string): boolean {
  try {
    const r = spawnSync(cmd, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 5000 });
    return !r.error && r.status === 0;
  } catch {
    return false;
  }
}

function piAgentRg(): string | null {
  const exe = process.platform === "win32" ? "rg.exe" : "rg";
  const homes = [os.homedir(), process.env.USERPROFILE, process.env.HOME].filter(Boolean) as string[];
  for (const h of homes) {
    const bin = path.join(h, ".pi", "agent", "bin", exe);
    if (!existsSync(bin)) continue;
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      /* continue */
    }
  }
  return null;
}

const esmRequire = createRequire(import.meta.url);

function findRgFromVscode(): string | null {
  const dirs = ["@vscode/ripgrep"];
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, "npm", "node_modules", "@vscode", "ripgrep"));
  dirs.push(path.join(path.dirname(process.execPath), "node_modules", "@vscode", "ripgrep"));
  for (const dir of dirs) {
    try {
      const { rgPath } = esmRequire(dir);
      if (rgPath) {
        accessSync(rgPath, constants.X_OK);
        return rgPath;
      }
    } catch {
      /* next */
    }
  }
  return null;
}

export function findRg(): string | null {
  if (_rgCache !== undefined) return _rgCache;
  _rgCache = piAgentRg() ?? (tryRg("rg") ? "rg" : findRgFromVscode());
  return _rgCache;
}

export function resetRgCache(): void {
  _rgCache = undefined;
}

const GB_SUPERSET = "GB18030";
const GB_FAMILY = new Set(["GBK", "GB2312", "GB_2312", "HZ-GB-2312", "CP936", "WINDOWS-936"]);

/**
 * Compute the list of encoding passes for a search pattern:
 * - Always run UTF-8 first; ASCII-only literals can use just this pass.
 * - Regex mode also runs legacy passes for ASCII patterns (Unicode classes and dots can match non-ASCII).
 * - In zero-config mode (`found === null`), non-ASCII patterns run `["UTF-8", "GB18030"]`.
 * - When a configuration file exists, collect declared multi-byte encodings and fold GB-family encodings into GB18030.
 */
export function buildEncodingPasses(found: FoundConfig | null, pattern: string, regex = false): string[] {
  const passes = ["UTF-8"];
  // An ASCII regex can still match non-ASCII text (e.g. \\p{Han} or a dot).
  if (!regex && /[^\x00-\x7f]/.test(pattern) === false) return passes;
  if (!found) {
    passes.push(GB_SUPERSET);
    return passes;
  }
  const { config } = found;
  const declared = new Set<string>();
  const add = (name: string | undefined | null) => {
    if (!name) return;
    let n: string | null = null;
    try {
      n = normalizeEncoding(name);
    } catch {
      n = null;
    }
    if (!n) return;
    if (n.toUpperCase() === "UTF-8") return;
    if (isSingleByteEncoding(n)) return;
    declared.add(n.toUpperCase());
  };
  add(config.sourceEncoding);
  add(config.writeEncoding);
  for (const c of config.autoCandidates ?? []) add(c);
  for (const ov of config.overrides ?? []) {
    add(ov.encoding);
    add(ov.writeEncoding);
    for (const c of ov.autoCandidates ?? []) add(c);
  }
  const hasSuperset = declared.has(GB_SUPERSET);
  for (const enc of [...declared].sort()) {
    if (hasSuperset && GB_FAMILY.has(enc)) continue;
    passes.push(enc);
  }
  return passes;
}

function rgEncodingLabel(encoding: string): string | null {
  const up = encoding.toUpperCase();
  if (up === "UTF-8" || up === "UTF8") return null;
  return encoding.toLowerCase();
}

interface RawMatch {
  file: string;
  line: number;
  text: string | undefined;
  encoding: string;
  /** ripgrep's line is pure ASCII, which every supported encoding represents identically. */
  asciiLine?: boolean;
}

// Control characters below 0x20 never appear inside a multi-byte sequence of any supported encoding,
// and neither does 0x7F, so an ASCII-only line cannot hide an aliased trail byte.
const ASCII_LINE = /^[\x00-\x7f]*$/;

function buildRgArgs(input: GrepInput, encoding: string, searchPath: string): string[] {
  const args: string[] = ["--json", "--line-number", "--color=never", "--hidden"];
  const enc = rgEncodingLabel(encoding);
  if (enc) args.push("--encoding", enc);
  if (input.ignoreCase) args.push("--ignore-case");
  if (input.literal) args.push("--fixed-strings");
  if (input.glob) args.push("--glob", input.glob);
  for (const d of DEFAULT_EXCLUDE_DIRS) args.push("--glob", `!**/${d}/**`);
  args.push("--", input.pattern, searchPath);
  return args;
}

export interface GrepDetails {
  truncation?: ReturnType<typeof truncateHead>;
  matchLimitReached?: number;
  linesTruncated?: boolean;
  searchedWith?: string[];
  skippedPasses?: string[];
}

function runRgPass(
  rg: string,
  args: string[],
  limit: number,
  accept: (match: RawMatch) => boolean,
  signal?: AbortSignal,
  /** Aborting this ends the pass early but keeps the matches found so far, unlike the caller's abort. */
  stop?: AbortSignal,
): Promise<{ matches: RawMatch[]; error: string | null; hitLimit: boolean }> {
  return new Promise((resolve, reject) => {
    const matches: RawMatch[] = [];
    let stderr = "";
    let hitLimit = false;
    let settled = false;
    const stopNow = () => {
      hitLimit = true;
      child.kill();
    };
    const done = (error: string | null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", abort);
      resolve({ matches, error, hitLimit });
    };
    const child = spawn(rg, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const abort = () => child.kill();
    // Only the partial last line of a chunk is carried over, so splitting stays linear in output size.
    let carry = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      if (settled || hitLimit || signal?.aborted) return;
      const text = carry ? carry + chunk : chunk;
      carry = "";
      let pos = 0;
      for (;;) {
        const nl = text.indexOf("\n", pos);
        if (nl < 0) {
          carry = text.slice(pos);
          break;
        }
        const line = text.slice(pos, nl);
        pos = nl + 1;
        if (!line) continue;
        let ev: {
          type?: string;
          data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
        };
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        if (ev.type !== "match") continue;
        const match: RawMatch = {
          file: ev.data?.path?.text ?? "",
          line: ev.data?.line_number as number,
          text: ev.data?.lines?.text,
          encoding: "",
        };
        try {
          if (!accept(match)) continue;
        } catch (err) {
          settled = true;
          signal?.removeEventListener("abort", abort);
          child.kill();
          reject(err);
          return;
        }
        matches.push(match);
        if (matches.length >= limit) {
          hitLimit = true;
          child.kill();
          return;
        }
      }
    });
    child.stderr?.on("data", (c: Buffer) => (stderr += c.toString()));
    child.on("error", (e) => done(e.message));
    child.on("close", (code) => {
      const ok = code === 0 || code === 1 || hitLimit;
      done(ok ? null : stderr.trim() || `rg exited with code ${code}`);
    });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    stop?.addEventListener("abort", stopNow, { once: true });
    if (stop?.aborted) stopNow();
  });
}

function ruleContextFor(abs: string, found: FoundConfig | null) {
  if (!found) return null;
  const rule = resolveFileRule(abs, found);
  return {
    sourceEncoding: rule.sourceEncoding,
    autoCandidates: rule.autoCandidates,
    force: rule.force,
  };
}

function sameDecodeFamily(vEncoding: string, passEncoding: string): boolean {
  const a = normalizeEncoding(vEncoding);
  const b = normalizeEncoding(passEncoding);
  if (!a || !b) return false;
  const up = (x: string) => x.toUpperCase();
  if (up(a) === up(b)) return true;
  return (up(a) === GB_SUPERSET && GB_FAMILY.has(up(b))) || (up(b) === GB_SUPERSET && GB_FAMILY.has(up(a)));
}

export interface SearchResult {
  text: string;
  details: GrepDetails;
  searchedWith: string[];
  skippedPasses: string[];
}

export async function searchFiles(rootAbs: string, input: GrepInput, signal?: AbortSignal): Promise<SearchResult | null> {
  const rg = findRg();
  if (!rg) return null;

  const searchPath = path.resolve(rootAbs, input.path || ".");
  let isDir = true;
  try {
    isDir = statSync(searchPath).isDirectory();
  } catch {
    return null;
  }
  const found = await findNearestConfig(isDir ? searchPath : path.dirname(searchPath));

  const passes = buildEncodingPasses(found, input.pattern, !input.literal);
  const effectiveLimit = Math.max(1, input.limit ?? DEFAULT_LIMIT);
  const collected: RawMatch[] = [];
  const seen = new Set<string>();
  const used: string[] = [];
  const skipped: string[] = [];

  // The exhaustive candidate list only serves /charset-init; a search needs the verdict alone.
  const verdictFor = (abs: string) => {
    const v = classifyFileCached(abs, ruleContextFor(abs, found), { exhaustive: false });
    return v.kind === "binary" || v.kind === "unknown" ? null : v;
  };
  // ripgrep reports each file's matches consecutively and output is sorted by file, so one entry suffices.
  let source: LineSource | null = null;
  const sourceFor = (abs: string): LineSource | null => {
    // Hits arrive per file; the cached entry must not cost a stat() per line.
    if (source && source.abs === abs) return source;
    const v = verdictFor(abs);
    if (!v) return null;
    source = lineSourceFor(abs, v.encoding);
    return source;
  };

  // Regex semantics belong to ripgrep. Never re-run arbitrary patterns in Node's
  // backtracking engine: Rust syntax differs and a JS retry can block the host.
  const literalHitsLine = (line: string): boolean => input.ignoreCase
    ? line.toLowerCase().includes(input.pattern.toLowerCase())
    : line.includes(input.pattern);

  /** Verify a match against the file's classified encoding to discard false-positive mojibake hits. */
  const trusted = (abs: string, m: RawMatch): boolean => {
    // An ASCII-only line from ripgrep is exact in every encoding, so the file needs no classification.
    // This also surfaces hits in text whose encoding is undecidable, as long as the matched line is ASCII.
    if (m.text !== undefined && ASCII_LINE.test(m.text)) {
      m.asciiLine = true;
      return true;
    }
    const v = verdictFor(abs);
    if (!v) return false;
    // The automatic pass uses the file's UTF-16 BOM before searching.
    if (m.encoding === "UTF-8" && (v.kind === "utf16le" || v.kind === "utf16be")) return true;
    if (v.kind === "ascii" || sameDecodeFamily(v.encoding, m.encoding)) return true;
    if (isUtf16Or32Encoding(v.encoding) || isUtf16Or32Encoding(m.encoding)) return false;

    // Literal ASCII searches can safely reuse a byte-oriented UTF-8 pass, but
    // only if the literal is also present in the correctly decoded source line.
    // Regex matches from a mismatched encoding wait for their proper pass.
    if (!input.literal) return false;
    const line = sourceFor(abs)?.text(m.line);
    return line !== undefined && literalHitsLine(line);
  };

  // Passes are independent ripgrep scans, so they run concurrently: a regex over a pure UTF-8 tree pays
  // the cost of its slowest pass instead of the sum. The first pass to fill the limit stops the others.
  const full = new AbortController();
  let accepted = 0;
  await Promise.all(passes.map(async (enc) => {
    if (signal?.aborted) return;
    const passKeys = new Set<string>();
    const { matches, error } = await runRgPass(rg, buildRgArgs(input, enc, searchPath), effectiveLimit, (match) => {
      if (signal?.aborted || accepted >= effectiveLimit || !match.file || typeof match.line !== "number") return false;
      match.file = path.resolve(searchPath, match.file);
      match.encoding = enc;
      const key = `${match.file}:${match.line}`;
      if (seen.has(key) || passKeys.has(key) || !trusted(match.file, match)) return false;
      // Claimed immediately: concurrent passes must not both report one line.
      passKeys.add(key);
      seen.add(key);
      if (++accepted >= effectiveLimit) full.abort();
      return true;
    }, signal, full.signal);
    if (error) {
      skipped.push(`${enc}（${error.slice(0, 60)}）`);
      for (const key of passKeys) seen.delete(key);
      accepted -= passKeys.size;
      return;
    }
    used.push(enc);
    for (const match of matches) collected.push(match);
  }));
  const passOrder = (a: string, b: string) => passes.indexOf(a) - passes.indexOf(b);
  used.sort(passOrder);
  skipped.sort(passOrder);

  return formatLikeBuiltin(searchPath, collected, effectiveLimit, input, used, skipped, {
    text: (abs, line) => sourceFor(abs)?.text(line),
    count: (abs) => sourceFor(abs)?.count ?? 0,
  });
}

function formatLikeBuiltin(
  searchPath: string,
  matches: RawMatch[],
  effectiveLimit: number,
  input: GrepInput,
  used: string[],
  skipped: string[],
  lines: { text(abs: string, line: number): string | undefined; count(abs: string): number },
): SearchResult {
  const details: SearchResult["details"] = {};
  if (matches.length === 0) {
    return {
      text: "No matches found",
      details,
      searchedWith: used,
      skippedPasses: skipped,
    };
  }
  matches.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const isDir = (() => {
    try {
      return statSync(searchPath).isDirectory();
    } catch {
      return false;
    }
  })();
  const formatPath = (f: string) => {
    if (isDir) {
      const rel = path.relative(searchPath, f);
      // Only a path that actually escapes the search root falls back to the bare name; "..notes" does not.
      if (rel && rel !== ".." && !rel.startsWith(".." + path.sep)) return rel.replace(/\\/g, "/");
    }
    return path.basename(f);
  };
  const contextValue = input.context && input.context > 0 ? input.context : 0;
  let linesTruncated = false;
  const outputLines: string[] = [];
  let totalBytes = 0;
  let totalLines = 0;
  const appendLine = (line: string) => {
    // Keep the first overflowing record so the host can truncate it at a newline.
    if (totalBytes <= DEFAULT_MAX_BYTES) outputLines.push(line);
    totalBytes += Buffer.byteLength(line) + (totalLines ? 1 : 0);
    totalLines++;
    for (let pos = line.indexOf("\n"); pos !== -1; pos = line.indexOf("\n", pos + 1)) totalLines++;
  };
  for (const m of matches) {
    const rel = formatPath(m.file);
    if (contextValue === 0) {
      const lineText = m.asciiLine ? m.text! : lines.text(m.file, m.line) ?? m.text ?? "";
      const sanitized = lineText.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "");
      const { text: t, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      appendLine(`${rel}:${m.line}: ${t}`);
      continue;
    }
    const total = lines.count(m.file);
    if (!total) {
      // Context needs the file's encoding; an ASCII match line is still exact on its own.
      const own = m.asciiLine ? truncateLine(m.text!.replace(/\r\n/g, "\n").replace(/\r/g, "").replace(/\n$/, "")) : undefined;
      appendLine(own ? `${rel}:${m.line}: ${own.text}` : `${rel}:${m.line}: (unable to read file)`);
      if (own?.wasTruncated) linesTruncated = true;
      continue;
    }
    const start = Math.max(1, m.line - contextValue);
    const end = Math.min(total, m.line + contextValue);
    for (let cur = start; cur <= end; cur++) {
      const sanitized = (lines.text(m.file, cur) ?? "").replace(/\r/g, "");
      const { text: t, wasTruncated } = truncateLine(sanitized);
      if (wasTruncated) linesTruncated = true;
      appendLine(cur === m.line ? `${rel}:${cur}: ${t}` : `${rel}-${cur}- ${t}`);
    }
  }
  const rawOutput = outputLines.join("\n");
  const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
  if (truncation.truncated) {
    truncation.totalBytes = totalBytes;
    truncation.totalLines = totalLines;
  }
  let output = truncation.content;
  const notices: string[] = [];
  if (matches.length >= effectiveLimit) {
    notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
    details.matchLimitReached = effectiveLimit;
  }
  if (truncation.truncated) {
    notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
    details.truncation = truncation;
  }
  if (linesTruncated) {
    notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
    details.linesTruncated = true;
  }
  if (notices.length > 0) output += `\n\n[${notices.join(". ")}]`;
  return { text: output, details, searchedWith: used, skippedPasses: skipped };
}

interface LineSource {
  abs: string;
  encoding: string;
  /** Number of LF-delimited lines, matching ripgrep's numbering even when a line contains a bare CR. */
  count: number;
  /** Decoded line without its LF terminator; undefined outside the file. */
  text(line: number): string | undefined;
}

/** Tiny files decode once; even one line costs more to set up than the whole decode. */
const WHOLE_DECODE_LIMIT = 64 * 1024;
/** Once a search asks for this many lines of one larger file, decode the rest of it once. */
const WHOLE_DECODE_AFTER = 64;

/**
 * Provide a file's lines to a search. Large files are indexed by LF so sparse hits decode only the lines
 * they print or verify, and switch to one whole-file decode once hits turn dense. Scanning raw bytes for
 * 0x0A is exact for every stateless encoding we support except UTF-16/32, where the byte can sit inside a
 * code unit; those and stateful encodings always decode the whole file.
 */
function lineSourceFor(abs: string, encoding: string): LineSource | null {
  let raw: Buffer;
  try {
    raw = readFileSync(abs);
  } catch {
    return null;
  }
  const whole = (): LineSource | null => {
    try {
      const rows = decodeToUtf8(raw, encoding).split("\n");
      return { abs, encoding, count: rows.length, text: (line) => rows[line - 1] };
    } catch {
      return null;
    }
  };
  if (raw.length <= WHOLE_DECODE_LIMIT || isUtf16Or32Encoding(encoding) || isStatefulEncoding(encoding)) return whole();
  const starts: number[] = [0];
  for (let i = 0; i < raw.length; i++) if (raw[i] === 0x0a) starts.push(i + 1);
  let requests = 0;
  let rows: string[] | null = null;
  return {
    abs, encoding, count: starts.length,
    text: (line) => {
      const from = starts[line - 1];
      if (from === undefined) return undefined;
      if (rows) return rows[line - 1];
      const to = starts[line] ?? raw.length;
      const decoded = decodeToUtf8(raw.subarray(from, to), encoding);
      if (++requests >= WHOLE_DECODE_AFTER) {
        try { rows = decodeToUtf8(raw, encoding).split("\n"); } catch { /* Keep range decoding. */ }
      }
      return decoded.endsWith("\n") ? decoded.slice(0, -1) : decoded;
    },
  };
}

function isUtf16Or32Encoding(encoding: string): boolean {
  try {
    const norm = normalizeEncoding(encoding).toUpperCase();
    return norm.startsWith("UTF-16") || norm.startsWith("UTF-32");
  } catch {
    return false;
  }
}

export function createEncodingGrepDefinition(cwd: string): ToolDefinition<typeof grepSchema, GrepDetails> {
  const builtin = createGrepToolDefinition(cwd) as unknown as ToolDefinition<typeof grepSchema, GrepDetails>;

  return {
    name: "grep",
    label: "grep (encoding aware)",
    description: builtin.description,
    promptSnippet: "Search file contents for patterns (respects .gitignore; multi-encoding aware)",
    parameters: grepSchema,
    async execute(
      toolCallId: string,
      params: GrepInput,
      signal: AbortSignal | undefined,
      onUpdate: Parameters<typeof builtin.execute>[3],
      ctx: Parameters<typeof builtin.execute>[4],
    ): Promise<AgentToolResult<GrepDetails>> {
      const res = await searchFiles(cwd, params, signal);
      if (!res) {
        return builtin.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      return {
        content: [{ type: "text", text: res.text }],
        details: { ...res.details, searchedWith: res.searchedWith, skippedPasses: res.skippedPasses },
      };
    },
    renderCall: builtin.renderCall,
    renderResult: builtin.renderResult,
  };
}
