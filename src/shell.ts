// Shell output transcoding wrapper for bash and powershell tools (registered only when transcodeBash is enabled).
import { execFile, execFileSync } from "node:child_process";
import * as path from "node:path";
import { shellRuleFor, type ShellTranscodeRule } from "./config";
import { createOutputTranscoder, type TranscodeStats } from "./encoding/stream-transcode";
import { resolveReadPlan } from "./resolve";
import { pushShellNote } from "./notify";
import { isSupportedEncoding, normalizeEncoding } from "./encoding/converter";

export interface ShellOperationsLike {
  exec: (
    command: string,
    cwd: string,
    options: {
      onData: (data: Buffer) => void;
      signal?: AbortSignal;
      timeout?: number;
      env?: NodeJS.ProcessEnv;
    },
  ) => Promise<{ exitCode: number | null }>;
}

let lastStats: TranscodeStats | null = null;
export function lastShellTranscodeStats(): TranscodeStats | null {
  return lastStats;
}

const CODEPAGE_TO_ICONV: Record<number, string | null> = {
  65001: null,
  936: "GB18030",
  950: "Big5",
  932: "CP932",
  949: "CP949",
  1252: "windows-1252",
  1250: "windows-1250",
  1251: "windows-1251",
  1254: "windows-1254",
  1256: "windows-1256",
  437: "cp437",
  850: "cp850",
  852: "cp852",
  866: "cp866",
};

let osEncodingCache: string | null | undefined;
let osEncodingPromise: Promise<string | null> | null = null;

function parseChcpOutput(out: string): string | null {
  const m = /(\d{3,5})/.exec(out);
  const cp = m ? Number(m[1]) : NaN;
  const rawEnc = Number.isFinite(cp) ? (CODEPAGE_TO_ICONV[cp] ?? null) : null;
  return rawEnc && isSupportedEncoding(rawEnc) ? normalizeEncoding(rawEnc) : null;
}

function posixLocaleEncoding(): string | null {
  const loc = process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "";
  const charset = (loc.split(".")[1] || "").split("@")[0].toUpperCase();
  if (!charset || charset === "UTF-8" || charset === "UTF8") return null;
  let resolved: string | null = null;
  if (charset === "GBK" || charset === "GB2312" || charset === "GB18030") resolved = "GB18030";
  else if (charset === "BIG5") resolved = "Big5";
  else if (charset === "EUC-KR") resolved = "CP949";
  else if (charset === "SHIFTJIS" || charset === "SJIS") resolved = "CP932";
  else {
    try {
      resolved = normalizeEncoding(charset);
    } catch {
      resolved = null;
    }
  }
  return resolved && isSupportedEncoding(resolved) ? resolved : null;
}

/** Detect the OS console codepage (chcp on Windows; LC_ALL/LC_CTYPE/LANG on POSIX). */
export function osConsoleEncoding(): string | null {
  if (osEncodingCache !== undefined) return osEncodingCache;
  if (process.platform === "win32") {
    try {
      const out = execFileSync("chcp.com", [], { encoding: "latin1", timeout: 5000, windowsHide: true });
      osEncodingCache = parseChcpOutput(out);
    } catch {
      osEncodingCache = null;
    }
  } else {
    osEncodingCache = posixLocaleEncoding();
  }
  return osEncodingCache;
}

/** Non-blocking counterpart to osConsoleEncoding used on the async shell execution path. */
export async function osConsoleEncodingAsync(): Promise<string | null> {
  if (osEncodingCache !== undefined) return osEncodingCache;
  if (process.platform !== "win32") {
    osEncodingCache = posixLocaleEncoding();
    return osEncodingCache;
  }
  if (!osEncodingPromise) {
    osEncodingPromise = new Promise<string | null>((resolve) => {
      execFile("chcp.com", [], { encoding: "latin1", timeout: 5000, windowsHide: true }, (err, stdout) => {
        osEncodingCache = err ? null : parseChcpOutput(stdout);
        osEncodingPromise = null;
        resolve(osEncodingCache);
      });
    });
  }
  return osEncodingPromise;
}

export function _resetOsEncodingCache(): void {
  osEncodingCache = undefined;
  osEncodingPromise = null;
}

const DUMP_CMDS = new Set(["type", "cat", "more", "less", "head", "tail", "get-content", "gc"]);
const DUMP_VALUE_FLAGS = new Set([
  "-n", "-c", "--lines", "--bytes",
  "-encoding", "-totalcount", "-tail", "-head", "-readcount", "-delimiter", "-filter", "-include", "-exclude",
]);
const DUMP_PATH_FLAGS = new Set(["-path", "-literalpath"]);

/** Extract the target file path from a single-file dump command (returns null for wildcards, redirects, or multiple files). */
export function dumpCommandPath(command: string): string | null {
  const segments = command.split(/[|;&\n]+/);
  for (const seg of segments) {
    const toks = seg
      .trim()
      .match(/(?:"[^"]*"|'[^']*'|[^\s]+)+/g)
      ?.map((t) => t.replace(/^["']|["']$/g, ""));
    if (!toks || toks.length < 2) continue;
    const cmd = toks[0].toLowerCase().replace(/\.exe$/, "");
    if (!DUMP_CMDS.has(cmd)) continue;
    const args = toks.slice(1);
    const paths: string[] = [];
    let hasRedirect = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      const low = a.toLowerCase();
      if (a === ">" || a === ">>" || a.startsWith(">")) {
        hasRedirect = true;
        break;
      }
      if (DUMP_PATH_FLAGS.has(low)) {
        if (i + 1 < args.length) paths.push(args[++i]);
        continue;
      }
      if (DUMP_VALUE_FLAGS.has(low)) {
        i++; // skip option value (e.g. -Encoding Default, -n 20)
        continue;
      }
      if (a.startsWith("-") || /^\d+$/.test(a)) continue;
      paths.push(a);
    }
    if (hasRedirect || paths.length !== 1) continue;
    const p = paths[0];
    if (/[*?\[\]]/.test(p)) continue;
    return p;
  }
  return null;
}

export async function fileDumpEncodingForCommand(command: string, cwd: string): Promise<string | null> {
  const rel = dumpCommandPath(command);
  if (!rel) return null;
  const abs = path.resolve(cwd, rel);
  try {
    const plan = await resolveReadPlan(abs);
    if (!plan || !plan.transcoded) return null;
    if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown") return null;
    return plan.encoding;
  } catch {
    return null;
  }
}

export function makeTranscodingShellOperations(base: ShellOperationsLike, rule: ShellTranscodeRule): ShellOperationsLike {
  return {
    exec: async (command, cwd, options) => {
      // Refresh shell rule per working directory so subdirectory overrides and live config edits take effect without restart.
      const active = shellRuleFor(cwd) ?? rule;
      const explicit = typeof active.mode === "string" && active.mode !== "auto" ? active.mode : null;
      const preferred = (active.fileDump ? await fileDumpEncodingForCommand(command, cwd) : null) ?? explicit;
      const fallback = active.sourceEncoding ?? (await osConsoleEncodingAsync());
      const t = createOutputTranscoder({
        candidates: active.autoCandidates,
        priorityEncoding: active.sourceEncoding,
        fallbackEncoding: fallback,
        preferredEncoding: preferred,
      });
      const forward = (buf: Buffer) => {
        if (buf.length > 0) options.onData(buf);
      };
      try {
        return await base.exec(command, cwd, {
          ...options,
          onData: (chunk: Buffer) => forward(t.push(chunk)),
        });
      } finally {
        forward(t.finish());
        lastStats = t.stats();
        const st = lastStats;
        if (st.mode === "transcoded") {
          pushShellNote(
            `bash 输出已由 ${st.encoding} 转成 UTF-8（${st.inBytes}B->${st.outBytes}B；依据：${st.basis ?? "n/a"}${
              st.lossy ? "；转码结果仍含 U+FFFD，输出中混有目标编码无法表示的字节" : ""
            }）。可通过 transcodeBash:false 关闭。`,
          );
        }
      }
    },
  };
}
