// Shell bypass guard (`tool_call` hook for bash/powershell):
// Prevents LLM agents from accidentally corrupting GBK/CJK/UTF-16/CRLF files by sneaking around
// pi-charset's read/edit/apply_patch/write gates via python -c, iconv, sed -i, Set-Content, or shell redirects.
import { existsSync, statSync } from "node:fs";
import * as path from "node:path";
import { findNearestConfig, inferAdaptiveRuleAsync, type ShellGuardMode } from "./config";
import { classifyFileCached } from "./encoding/classify";

export interface ShellGuardVerdict {
  readonly action: "allow" | "warn" | "block";
  readonly rule?: string;
  readonly reason?: string;
}

interface HazardMatch {
  readonly rule: string;
  readonly detail: string;
  /** Candidate file paths referenced by the command (if extractable). */
  readonly targets: string[];
}

const SKIP_REDIRECT_TARGETS = /^(?:\/dev\/(?:null|stdout|stderr|tty)|nul|con|prn|aux)$/i;
const BUILD_OR_LOG_EXT = /\.(?:log|tmp|temp|out|err|pid|lock|bin|o|obj|exe|dll|so|a|lib|zip|tar|gz|png|jpg|pdf|csv|diff|patch)$/i;
const SOURCE_OR_TEXT_EXT = /\.(?:c|h|cc|hh|cpp|hpp|cxx|hxx|ino|s|asm|java|jsp|kt|kts|scala|cs|py|pyi|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|rb|php|swift|dart|lua|sh|bash|zsh|ps1|bat|cmd|sql|xml|html|htm|css|scss|less|md|txt|json|jsonc|yaml|yml|toml|ini|cfg|conf|properties|cmake|mk|vue|svelte|proto|graphql)$/i;

const RE_ICONV = /(?:^|[|;&\n\s"'])(?:iconv|dos2unix|unix2dos|nkf|uconv|recode|enca|convmv)(?:\.exe)?(?:\s|$|["'])/i;
const RE_SED_INPLACE = /(?:^|[|;&\n\s"'])(?:g?sed)(?:\.exe)?\s+(?:[^|;&\n]*\s)?(?:-[a-zA-Z]*i(?:[a-zA-Z0-9._'"]*)?|--in-place(?:=[^\s]*)?)(?:\s|$)/;
const RE_PERL_INPLACE = /(?:^|[|;&\n\s"'])perl(?:\.exe)?\s+(?:[^|;&\n]*\s)?-[a-zA-Z]*i(?:\S*)?(?:\s|$)/;
const RE_AWK_INPLACE = /(?:^|[|;&\n\s"'])g?awk(?:\.exe)?\s+[^|;&\n]*-i\s+inplace\b/;
const RE_RUBY_INPLACE = /(?:^|[|;&\n\s"'])ruby(?:\.exe)?\s+(?:[^|;&\n]*\s)?-[a-zA-Z]*i(?:\S*)?(?:\s|$)/;

// Inline python one-liner (-c "..." / -c"...") or heredoc (python << EOF) writing files or running chardet/encoding conversion.
const RE_PYTHON_CMD = /(?:^|[|;&\n\s"'])(?:python3?|py)(?:\.exe)?(?:\s+-\d(?:\.\d+)?)?\s+(?:[^|;&\n]*?-c(?:\s+|["'])|[^|;&\n]*<<-?\s*['"]?\w)/i;
const RE_PYTHON_WRITE_OR_TRANSCODE = /\b(?:open\s*\([^)]*(?:mode\s*=\s*)?['"](?:[wax+]|r\+)|codecs\.open\s*\(|write_text\s*\(|write_bytes\s*\(|chardet\b|charset_normalizer\b|iconv\b)|\.write\s*\(/i;

// Inline node/bun/deno one-liner (-e / --eval) or heredoc (node << EOF) writing files.
const RE_NODE_CMD = /(?:^|[|;&\n\s"'])(?:node|bun|deno)(?:\.exe)?\s+(?:[^|;&\n]*?(?:-e|--eval)(?:\s+|["'])|[^|;&\n]*<<-?\s*['"]?\w)/i;
const RE_NODE_WRITE = /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|createWriteStream|Bun\.write|Deno\.writeTextFile|Deno\.writeFile)\s*\(/;

// PowerShell file-write cmdlets / .NET static write APIs.
const RE_PS_WRITE = /(?:^|[|;&\n\s"'])(?:Set-Content|Add-Content|Out-File)\b|\[(?:System\.)?IO\.File\]::WriteAll(?:Text|Lines|Bytes)\b/i;

// Heredoc, echo/printf/cat redirection, or `tee [-a] <file>` writing to a file path (preserving quoted `;`).
const RE_HEREDOC_REDIRECT = /<<-?\s*['"]?\w+['"]?[^\n]*?>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/;
const RE_SIMPLE_WRITE_REDIRECT = /(?:^|[|;&\n]\s*)(?:cat|echo|printf|type)\b(?:[^|;&\n"']|"[^"\n]*"|'[^'\n]*')*?>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s|;&>]+))/i;
const RE_TEE_WRITE = /(?:^|[|;&\n]\s*)tee(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*(?:"([^"]+)"|'([^']+)'|([^\s|;&>-][^\s|;&>]*))/i;

function extractQuotedOrBarePaths(cmd: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /(?:"([^"\n]+)"|'([^'\n]+)'|([^\s|;&<>()'"=]+))/g;
  const nestedPathRe = /[\p{L}\p{N}_./\\:@-]+\.[A-Za-z0-9]{1,10}/gu;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cmd)) !== null) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (!raw || raw.startsWith("-") || raw.includes("://")) continue;
    if (SOURCE_OR_TEXT_EXT.test(raw) && !raw.includes("\n") && !/[;()=]/.test(raw)) {
      if (!seen.has(raw)) { seen.add(raw); out.push(raw); }
    } else if (m[1] || m[2]) {
      // Extract paths nested inside inline scripts such as `python -c "open('src/motor.c', 'w').write(...)"`.
      for (const nm of raw.matchAll(nestedPathRe)) {
        const sub = nm[0];
        if (SOURCE_OR_TEXT_EXT.test(sub) && !seen.has(sub)) {
          seen.add(sub);
          out.push(sub);
        }
      }
    }
  }
  return out.slice(0, 12);
}

/** Detect shell commands that mutate or transcode text files outside pi-charset's safety gates. */
export function detectShellEncodingHazard(command: string): HazardMatch | null {
  const cmd = command.trim();
  if (!cmd) return null;

  if (RE_ICONV.test(cmd)) {
    return {
      rule: "transcode-cli",
      detail: "Direct encoding/EOL conversion CLI (iconv/dos2unix/unix2dos/nkf/uconv/recode)",
      targets: extractQuotedOrBarePaths(cmd),
    };
  }
  if (RE_SED_INPLACE.test(cmd) || RE_PERL_INPLACE.test(cmd) || RE_AWK_INPLACE.test(cmd) || RE_RUBY_INPLACE.test(cmd)) {
    return {
      rule: "inplace-stream-edit",
      detail: "In-place stream editor (sed -i / perl -i / awk -i inplace / ruby -i) rewrites bytes in shell locale",
      targets: extractQuotedOrBarePaths(cmd),
    };
  }
  if (RE_PYTHON_CMD.test(cmd) && RE_PYTHON_WRITE_OR_TRANSCODE.test(cmd)) {
    return {
      rule: "python-inline-write",
      detail: "Inline Python file write or encoding conversion (-c open/write/codecs/chardet) bypasses pi-charset gates",
      targets: extractQuotedOrBarePaths(cmd),
    };
  }
  if (RE_NODE_CMD.test(cmd) && RE_NODE_WRITE.test(cmd)) {
    return {
      rule: "node-inline-write",
      detail: "Inline Node/Bun/Deno file write (-e writeFile*) bypasses pi-charset gates",
      targets: extractQuotedOrBarePaths(cmd),
    };
  }
  if (RE_PS_WRITE.test(cmd)) {
    return {
      rule: "powershell-file-write",
      detail: "PowerShell Set-Content/Out-File/Add-Content/[IO.File]::WriteAll* rewrites files without encoding preservation",
      targets: extractQuotedOrBarePaths(cmd),
    };
  }

  const heredoc = RE_HEREDOC_REDIRECT.exec(cmd);
  if (heredoc) {
    const dest = (heredoc[1] ?? heredoc[2] ?? heredoc[3] ?? "").trim();
    if (dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest)) {
      return {
        rule: "shell-redirect-write",
        detail: `Shell heredoc redirection writes "${dest}" directly without encoding/BOM/EOL preservation`,
        targets: [dest],
      };
    }
  }

  const redir = RE_SIMPLE_WRITE_REDIRECT.exec(cmd) ?? RE_TEE_WRITE.exec(cmd);
  if (redir) {
    const dest = (redir[1] ?? redir[2] ?? redir[3] ?? "").trim();
    if (dest && !SKIP_REDIRECT_TARGETS.test(dest) && !BUILD_OR_LOG_EXT.test(dest) && SOURCE_OR_TEXT_EXT.test(dest)) {
      return {
        rule: "shell-redirect-write",
        detail: `Shell redirection/tee writes source/text file "${dest}" directly without encoding/BOM/EOL preservation`,
        targets: [dest],
      };
    }
  }

  return null;
}

function isLegacyEncodedFile(absPath: string): boolean {
  try {
    if (!existsSync(absPath)) return false;
    const st = statSync(absPath);
    if (!st.isFile() || st.size === 0 || st.size > 4 * 1024 * 1024) return false;
    const v = classifyFileCached(absPath, null, { exhaustive: false });
    return v.kind === "cjk" || v.kind === "utf16le" || v.kind === "utf16be" || v.kind === "utf8-bom" || v.kind === "unknown";
  } catch {
    return false;
  }
}

/**
 * Evaluate whether a bash/powershell tool call should be blocked, warned, or allowed:
 * - Explicit `.pi-charset.json` present: honors `shellGuard` (default `"block"`).
 * - Zero-config mode (no `.pi-charset.json`): blocks automatically whenever any target file or
 *   the working directory's sibling inference detects non-UTF-8 files (GBK/Big5/Shift_JIS/EUC-KR/UTF-16),
 *   while staying transparent in pure UTF-8 workspaces.
 */
export async function evaluateShellGuard(command: string, cwd: string): Promise<ShellGuardVerdict> {
  const hazard = detectShellEncodingHazard(command);
  if (!hazard) return { action: "allow" };

  const found = await findNearestConfig(cwd);
  let mode: ShellGuardMode | null = null;
  if (found) {
    mode = found.config.shellGuard ?? "block";
  } else {
    // Zero-config mode: guard activates automatically when any target file or directory sibling is non-UTF-8.
    const resolvedTargets = hazard.targets.map((t) => path.resolve(cwd, t));
    const hitsLegacyTarget = resolvedTargets.some(isLegacyEncodedFile);
    let legacyDir = hitsLegacyTarget;
    if (!legacyDir) {
      const probePath = resolvedTargets[0] ?? path.join(cwd, "__probe__.c");
      const inferred = await inferAdaptiveRuleAsync(probePath, null);
      legacyDir = inferred.sourceEncoding.toUpperCase() !== "UTF-8";
    }
    mode = legacyDir ? "block" : "allow" as unknown as ShellGuardMode;
    if (!legacyDir) return { action: "allow" };
  }

  if (mode === "off") return { action: "allow" };

  const reason =
    `[pi-charset shellGuard: ${hazard.rule}] ${hazard.detail}. ` +
    `Use Pi's read / edit (edits, hashlines, patch, wholeFile) / apply_patch / write tools instead so on-disk encoding (GBK/GB18030/UTF-16/UTF-8), BOM, CRLF/LF, Gate 1/2/3, and /charset-undo stay intact. ` +
    `If an intentional shell conversion is required, ask the user or set "shellGuard": "off" in .pi-charset.json.`;

  return { action: mode === "warn" ? "warn" : "block", rule: hazard.rule, reason };
}
