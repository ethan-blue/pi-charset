// Controlled encoding maintenance, rule inspection, and project-hint discovery:
// - /charset-explain <path>: full decision trace (bytes, config/override, adaptive rule, BOM, EOL, project hints).
// - /charset-normalize-eol <path> --to crlf|lf [--dry-run]: atomic, encoding-preserving EOL normalization with /charset-undo.
// - /charset-convert <path> --to <enc> [--bom|--no-bom] [--dry-run]: Gate-1/2 verified transcoding with /charset-undo.
// - detectProjectHints(dir): reads .editorconfig, .gitattributes, pom.xml, CMakeLists.txt for prior encoding/EOL signals.
import { constants, existsSync, readFileSync } from "node:fs";
import { access, lstat, readFile } from "node:fs/promises";
import * as path from "node:path";
import { findNearestConfig, CONFIG_FILENAME } from "./config";
import { describeVerdict } from "./encoding/classify";
import {
  canEncodeAll,
  decodeToUtf8,
  encodeFromUtf8,
  formatUnmappableDetails,
  isSupportedEncoding,
  normalizeEncoding,
  unmappableDetails,
} from "./encoding/converter";
import { detectLineEndingKind, restoreLineEndings, type LineEndingStyle } from "./encoding/line-endings";
import { detectSupportedImageMimeType } from "./encoding/mime";
import { recordWrite } from "./journal";
import {
  afterWrite,
  atomicReplace,
  canonicalKey,
  verifyWritten,
  withPathLock,
  type ReadScope,
} from "./operations";
import { resolveReadPlan, resolveWritePlan } from "./resolve";

const BOM = {
  utf8: Buffer.from([0xef, 0xbb, 0xbf]),
  utf16le: Buffer.from([0xff, 0xfe]),
  utf16be: Buffer.from([0xfe, 0xff]),
} as const;

export interface ProjectHint {
  readonly source: string;
  readonly encoding?: string;
  readonly lineEnding?: LineEndingStyle;
  readonly detail: string;
}

/** Inspect .editorconfig, .gitattributes, pom.xml, and CMakeLists.txt in `dir` for declared encoding/EOL conventions. */
export function detectProjectHints(dir: string): ProjectHint[] {
  const hints: ProjectHint[] = [];
  const readSmall = (name: string): string | null => {
    const p = path.join(dir, name);
    if (!existsSync(p)) return null;
    try {
      const buf = readFileSync(p);
      return buf.length <= 256 * 1024 ? buf.toString("utf8") : null;
    } catch {
      return null;
    }
  };

  const ec = readSmall(".editorconfig");
  if (ec) {
    const charsetMatch = /^\s*charset\s*=\s*([^\s#;]+)/im.exec(ec);
    const eolMatch = /^\s*end_of_line\s*=\s*(crlf|lf)\b/im.exec(ec);
    if (charsetMatch || eolMatch) {
      const rawCharset = charsetMatch?.[1]?.trim();
      let enc: string | undefined;
      if (rawCharset) {
        const clean = rawCharset.toLowerCase() === "utf-8-bom" ? "UTF-8" : rawCharset;
        if (isSupportedEncoding(clean)) enc = normalizeEncoding(clean);
      }
      const lineEnding = eolMatch ? (eolMatch[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".editorconfig",
        ...(enc ? { encoding: enc } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [rawCharset ? `charset=${rawCharset}` : "", lineEnding ? `end_of_line=${lineEnding.toLowerCase()}` : ""]
          .filter(Boolean)
          .join(", "),
      });
    }
  }

  const ga = readSmall(".gitattributes");
  if (ga) {
    const wte = /working-tree-encoding=([^\s#]+)/i.exec(ga);
    const eol = /\beol=(crlf|lf)\b/i.exec(ga);
    if (wte || eol) {
      const enc = wte && isSupportedEncoding(wte[1]) ? normalizeEncoding(wte[1]) : undefined;
      const lineEnding = eol ? (eol[1].toUpperCase() as LineEndingStyle) : undefined;
      hints.push({
        source: ".gitattributes",
        ...(enc ? { encoding: enc } : {}),
        ...(lineEnding ? { lineEnding } : {}),
        detail: [wte ? `working-tree-encoding=${wte[1]}` : "", eol ? `eol=${eol[1].toLowerCase()}` : ""]
          .filter(Boolean)
          .join(", "),
      });
    }
  }

  const pom = readSmall("pom.xml");
  if (pom) {
    const m = /<project\.build\.sourceEncoding>\s*([^<\s]+)\s*<\/project\.build\.sourceEncoding>/i.exec(pom);
    if (m && isSupportedEncoding(m[1])) {
      hints.push({
        source: "pom.xml",
        encoding: normalizeEncoding(m[1]),
        detail: `project.build.sourceEncoding=${m[1]}`,
      });
    }
  }

  const cmake = readSmall("CMakeLists.txt");
  if (cmake) {
    const m = /(?:\/source-charset:|-finput-charset=)([A-Za-z0-9._-]+)/i.exec(cmake);
    if (m && isSupportedEncoding(m[1])) {
      hints.push({
        source: "CMakeLists.txt",
        encoding: normalizeEncoding(m[1]),
        detail: m[0],
      });
    }
  }

  return hints;
}

export interface MaintenanceResult {
  readonly ok: boolean;
  readonly text: string;
  readonly changed?: boolean;
}

/** Produce a full `git check-ignore -v` style explanation of how pi-charset reads and writes `absPath`. */
export async function explainFileEncoding(absPath: string, cwd: string): Promise<MaintenanceResult> {
  const rel = path.relative(cwd, absPath) || absPath;
  const found = await findNearestConfig(path.dirname(absPath));
  let raw: Buffer | null = null;
  let statDesc = "does not exist yet (new file)";
  try {
    const lst = await lstat(absPath);
    if (lst.isSymbolicLink()) statDesc = "symbolic link (write refused)";
    else if (!lst.isFile()) statDesc = "not a regular file";
    else {
      raw = await readFile(absPath);
      statDesc = `${raw.length}B${lst.nlink > 1 ? ` (${lst.nlink} hard links — write refused)` : ""}`;
    }
  } catch (e) {
    if ((e as { code?: string })?.code !== "ENOENT") {
      return { ok: false, text: `Cannot inspect ${rel}: ${(e as Error).message}` };
    }
  }

  const readPlan = await resolveReadPlan(absPath, raw, true);
  const writePlan = await resolveWritePlan(absPath, "", raw);
  const eol = raw ? detectLineEndingKind(raw, readPlan.verdict.encoding) : (readPlan.rule.newFileLineEnding ?? "default");
  const hints = detectProjectHints(found?.configDir ?? cwd);

  const lines = [
    `[charset-explain] ${rel} (${statDesc})`,
    `  Config: ${found ? `${found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)}${readPlan.rule.matchedPattern ? ` (override "${readPlan.rule.matchedPattern}")` : " (root rule)"}` : "zero-config adaptive mode"}`,
    `  Byte verdict: ${raw ? describeVerdict(readPlan.verdict) : "N/A (new file)"}`,
    `  Read encoding: ${readPlan.encoding}${readPlan.verdict.bom ? " (with BOM)" : ""}`,
    `  Write target: ${writePlan.encoding ?? "REJECTED"}${writePlan.addBom ? ` (BOM: ${writePlan.addBom})` : ""}`,
    `  Line endings: ${eol}${eol === "MIXED" ? " (writes refused; run /charset-normalize-eol)" : ""}`,
    `  Gates: unmappable=${readPlan.rule.unmappable}, verifyWrite=${readPlan.rule.verifyWrite}, protectUtf8=${readPlan.rule.protectUtf8}, force=${readPlan.rule.force}`,
  ];
  if (readPlan.verdict.candidates.length > 1) {
    lines.push(`  Candidates: ${readPlan.verdict.candidates.join(", ")}${readPlan.verdict.crossFamilyAmbiguous ? " (AMBIGUOUS — declare encoding in .pi-charset.json)" : ""}`);
  }
  if (writePlan.reject) lines.push(`  Write status: REJECTED — ${writePlan.reject}`);
  if (hints.length) {
    lines.push(`  Project hints: ${hints.map((h) => `${h.source}(${h.detail})`).join("; ")}`);
  }
  if (readPlan.warnings.length) {
    lines.push(`  Warnings: ${readPlan.warnings.join("; ")}`);
  }
  return { ok: true, text: lines.join("\n") };
}

async function loadEditableTarget(absPath: string): Promise<{ raw: Buffer; encoding: string; bomLen: number; rule: Awaited<ReturnType<typeof resolveReadPlan>>["rule"]; verdict: Awaited<ReturnType<typeof resolveReadPlan>>["verdict"] }> {
  const lst = await lstat(absPath);
  if (lst.isSymbolicLink()) throw new Error(`[SYMLINK_REFUSED; not_applied] Refused to modify symbolic link: ${absPath}`);
  if (!lst.isFile()) throw new Error(`[UNSUPPORTED_FILE; not_applied] Not a regular file: ${absPath}`);
  if (lst.nlink > 1) throw new Error(`[HARDLINK_REFUSED; not_applied] Refused to modify hard-linked file (${lst.nlink} links): ${absPath}`);
  await access(absPath, constants.R_OK | constants.W_OK);
  const raw = await readFile(absPath);
  if (detectSupportedImageMimeType(raw)) throw new Error(`[UNSUPPORTED_FILE; not_applied] Binary image file cannot be modified: ${absPath}`);
  const plan = await resolveReadPlan(absPath, raw, true);
  if (plan.verdict.kind === "binary" || plan.verdict.kind === "unknown") {
    throw new Error(`[GATE3_REJECTED; not_applied] Refused to modify ${plan.verdict.kind.toUpperCase()} file: ${absPath}`);
  }
  const encoding = plan.verdict.kind === "ascii"
    ? normalizeEncoding(plan.rule.writeEncoding || plan.rule.sourceEncoding)
    : plan.verdict.encoding;
  const bomBytes =
    encoding === "UTF-8" ? BOM.utf8 : encoding === "UTF-16LE" ? BOM.utf16le : encoding === "UTF-16BE" ? BOM.utf16be : null;
  const bomLen = bomBytes && raw.subarray(0, bomBytes.length).equals(bomBytes) ? bomBytes.length : 0;
  return { raw, encoding, bomLen, rule: plan.rule, verdict: plan.verdict };
}

/**
 * Safely normalize line endings of `absPath` to CRLF or LF while preserving exact on-disk encoding and BOM.
 * Atomic replacement + Gate 2 verification + /charset-undo journaling (resolves MIXED_EOL without shell bypass).
 */
export async function normalizeFileLineEndings(
  absPath: string,
  style: LineEndingStyle,
  scope: ReadScope,
  dryRun = false,
): Promise<MaintenanceResult> {
  return withPathLock(absPath, async () => {
    const epoch = scope.epoch;
    const { raw, encoding, bomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === style || currentEol === "NONE") {
      return { ok: true, changed: false, text: `No change needed: ${absPath} already uses ${currentEol} (${encoding}).` };
    }
    const bodyRaw = bomLen ? raw.subarray(bomLen) : raw;
    const text = decodeToUtf8(bodyRaw, encoding);
    const normalized = restoreLineEndings(text, style);
    const encodedBody = encoding === "UTF-8" ? Buffer.from(normalized, "utf8") : encodeFromUtf8(normalized, encoding);
    if (decodeToUtf8(encodedBody, encoding) !== normalized) {
      throw new Error(`[GATE1_UNMAPPABLE; not_applied] Round-trip check failed for ${encoding} during EOL normalization.`);
    }
    const out = bomLen ? Buffer.concat([raw.subarray(0, bomLen), encodedBody]) : encodedBody;
    if (dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would normalize ${absPath} EOL: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B).`,
      };
    }
    await atomicReplace(absPath, out, raw);
    await recordWrite(absPath, raw, out, "write");
    if (rule.verifyWrite !== false) {
      const problem = await verifyWritten(absPath, out, normalized, encoding, rule, bomLen, true);
      if (problem) throw new Error(`[GATE2_VERIFY_FAILED; unknown] Post-write check failed: ${problem}`);
    }
    afterWrite(absPath, out, scope, await canonicalKey(absPath), epoch);
    return {
      ok: true,
      changed: true,
      text: `Normalized ${absPath} line endings: ${currentEol} -> ${style} (${encoding}, ${raw.length}B -> ${out.length}B; /charset-undo available).`,
    };
  });
}

/**
 * Controlled encoding conversion with Gate 1 unmappable pre-flight, BOM control, Gate 2 verification,
 * and /charset-undo journaling — removes any need to disable shellGuard or invoke `iconv`.
 */
export async function convertFileEncoding(
  absPath: string,
  targetLabel: string,
  scope: ReadScope,
  opts?: { bom?: boolean; dryRun?: boolean },
): Promise<MaintenanceResult> {
  if (!isSupportedEncoding(targetLabel)) {
    return { ok: false, text: `Unsupported target encoding: "${targetLabel}".` };
  }
  const targetEncoding = normalizeEncoding(targetLabel);
  return withPathLock(absPath, async () => {
    const epoch = scope.epoch;
    const { raw, encoding: srcEncoding, bomLen: srcBomLen, rule, verdict } = await loadEditableTarget(absPath);
    const currentEol = detectLineEndingKind(raw, verdict.encoding);
    if (currentEol === "MIXED") {
      throw new Error(
        `[MIXED_EOL; not_applied] Refused to convert ${absPath}: file has mixed CRLF/LF. Run /charset-normalize-eol first.`,
      );
    }
    const bodyRaw = srcBomLen ? raw.subarray(srcBomLen) : raw;
    const text = decodeToUtf8(bodyRaw, srcEncoding);
    if (!canEncodeAll(text, targetEncoding)) {
      const details = unmappableDetails(text, targetEncoding, 12);
      throw new Error(
        `[GATE1_UNMAPPABLE; not_applied] Cannot convert ${absPath} to ${targetEncoding}: unmappable chars ${formatUnmappableDetails(details)}.`,
      );
    }
    const up = targetEncoding.toUpperCase();
    const wantBom =
      opts?.bom !== undefined
        ? opts.bom
        : up === "UTF-16LE" || up === "UTF-16BE"
          ? true
          : up === "UTF-8"
            ? srcBomLen > 0
            : false;
    const targetBom =
      wantBom && up === "UTF-8"
        ? BOM.utf8
        : wantBom && up === "UTF-16LE"
          ? BOM.utf16le
          : wantBom && up === "UTF-16BE"
            ? BOM.utf16be
            : Buffer.alloc(0);
    const encodedBody = up === "UTF-8" ? Buffer.from(text, "utf8") : encodeFromUtf8(text, targetEncoding);
    if (up !== "UTF-8" && decodeToUtf8(encodedBody, targetEncoding) !== text) {
      throw new Error(`[GATE1_UNMAPPABLE; not_applied] Lossless round-trip failed for target encoding ${targetEncoding}.`);
    }
    const out = targetBom.length ? Buffer.concat([targetBom, encodedBody]) : encodedBody;
    if (out.equals(raw)) {
      return { ok: true, changed: false, text: `No change needed: ${absPath} is already ${targetEncoding}${targetBom.length ? " (BOM)" : ""}.` };
    }
    if (opts?.dryRun) {
      return {
        ok: true,
        changed: true,
        text: `[dry-run] Would convert ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B).`,
      };
    }
    await atomicReplace(absPath, out, raw);
    await recordWrite(absPath, raw, out, "write");
    if (rule.verifyWrite !== false) {
      const problem = await verifyWritten(absPath, out, text, targetEncoding, rule, targetBom.length, true);
      if (problem) throw new Error(`[GATE2_VERIFY_FAILED; unknown] Post-write check failed: ${problem}`);
    }
    afterWrite(absPath, out, scope, await canonicalKey(absPath), epoch);
    return {
      ok: true,
      changed: true,
      text: `Converted ${absPath}: ${srcEncoding}${srcBomLen ? "(BOM)" : ""} -> ${targetEncoding}${targetBom.length ? "(BOM)" : ""} (${raw.length}B -> ${out.length}B; /charset-undo available).`,
    };
  });
}
