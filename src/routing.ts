// Pure three-state encoding route evaluator (zero Pi SDK imports):
// Distinguishes `native_safe`, `protected_required`, and `insufficient_evidence` using complete file bytes
// plus effective project/directory policy — never prefix-only sniffing.
import type { ResolvedConfig } from "./config";
import { classifyBuffer, exactRoundTrip, type Verdict } from "./encoding/classify";
import { detectLineEndingKind, type LineEndingKind } from "./encoding/line-endings";

export type RouteDecision = "native_safe" | "protected_required" | "insufficient_evidence";

export interface RouteEvaluation {
  readonly decision: RouteDecision;
  readonly reason: string;
  readonly verdict: Verdict | null;
  readonly eol: LineEndingKind | null;
}

/**
 * Evaluate whether an operation on `raw` (or a new file when `raw === null`) can safely use a native UTF-8+LF path,
 * requires the encoding-safe pipeline, or has insufficient/ambiguous evidence (never silently allowed through).
 */
export function evaluateEncodingRoute(
  raw: Buffer | null,
  rule: ResolvedConfig,
  op: "read" | "write" | "edit" | "grep" = "edit",
): RouteEvaluation {
  const writeEnc = rule.writeEncoding.toUpperCase();
  const srcEnc = rule.sourceEncoding.toUpperCase();

  if (raw === null) {
    if (writeEnc !== "UTF-8" || rule.newFileLineEnding === "CRLF" || (rule.preferSourceOverUtf8 && srcEnc !== "UTF-8")) {
      return {
        decision: "protected_required",
        reason: `New file inherits non-UTF-8 or CRLF policy (${rule.writeEncoding}, eol=${rule.newFileLineEnding ?? "default"}).`,
        verdict: null,
        eol: null,
      };
    }
    return {
      decision: "native_safe",
      reason: "New file targets plain UTF-8 with LF policy.",
      verdict: null,
      eol: null,
    };
  }

  const verdict = classifyBuffer(raw, rule, { exhaustive: true });
  const eol = verdict.kind === "binary" ? null : detectLineEndingKind(raw, verdict.encoding);

  if (
    verdict.kind === "binary" ||
    verdict.kind === "unknown" ||
    verdict.hasFffd ||
    verdict.configReason === "undecidable"
  ) {
    return {
      decision: "insufficient_evidence",
      reason: `File classified as ${verdict.kind}${verdict.configReason ? ` (${verdict.configReason})` : ""}${verdict.hasFffd ? " with U+FFFD" : ""}; cannot safely route as plain UTF-8.`,
      verdict,
      eol,
    };
  }
  if (verdict.crossFamilyAmbiguous) {
    return {
      decision: "insufficient_evidence",
      reason: `Bytes satisfy multiple encoding families (${verdict.candidates.join("/") || "ambiguous"}); explicit policy required.`,
      verdict,
      eol,
    };
  }
  if (eol === "MIXED") {
    return {
      decision: "protected_required",
      reason: "File has mixed CRLF/LF line endings; must route through protected pipeline.",
      verdict,
      eol,
    };
  }
  if (verdict.encoding.toUpperCase() !== "UTF-8" || verdict.bom || eol === "CRLF") {
    return {
      decision: "protected_required",
      reason: `File requires ${verdict.encoding}${verdict.bom ? " BOM" : ""} (${eol ?? "NONE"}) preservation.`,
      verdict,
      eol,
    };
  }
  // Dual-valid short byte sequences (e.g. 0xC2 0xA9: UTF-8 '©' vs GBK '漏') under a legacy-preferring rule
  // must stay on the protected path so project intent is honored rather than blindly treated as UTF-8.
  if (verdict.kind === "utf8" && srcEnc !== "UTF-8" && rule.preferSourceOverUtf8 && exactRoundTrip(raw, rule.sourceEncoding)) {
    return {
      decision: "protected_required",
      reason: `Valid UTF-8 bytes also round-trip cleanly in preferred legacy encoding ${rule.sourceEncoding}.`,
      verdict,
      eol,
    };
  }
  // Pure-ASCII or empty files inside a legacy/CRLF workspace need protected writes/edits so the first non-ASCII
  // insertion honors the workspace's target encoding and EOL instead of silently converting to UTF-8/LF.
  if (
    (raw.length === 0 || verdict.kind === "ascii") &&
    (op === "write" || op === "edit") &&
    (writeEnc !== "UTF-8" || rule.newFileLineEnding === "CRLF" || (rule.preferSourceOverUtf8 && srcEnc !== "UTF-8"))
  ) {
    return {
      decision: "protected_required",
      reason: `ASCII/empty file resides in ${rule.writeEncoding} (${rule.newFileLineEnding ?? "default"}) scope.`,
      verdict,
      eol,
    };
  }
  return {
    decision: "native_safe",
    reason: "Full file verified as BOM-less UTF-8/ASCII with LF/NONE EOL under UTF-8 policy.",
    verdict,
    eol,
  };
}
