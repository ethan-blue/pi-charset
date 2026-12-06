// Multi-file encoding-safe `apply_patch` tool (Codex V4A `*** Begin Patch` and standard unified multi-file diff).
// Enforces all-or-nothing pre-flight validation before any disk mutation and acquires path locks in sorted order.
import { lstat, mkdir, readFile, unlink } from "node:fs/promises";
import * as path from "node:path";
import { Type, type Static } from "typebox";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { renderDiff, type AgentToolResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  afterWrite,
  atomicReplace,
  canonicalKey,
  checkEditAbort,
  commitPlanLocked,
  loadSnapshot,
  prepareEditWithPlan,
  prepareNewFileWrite,
  verifyWritten,
  withPathLocks,
  type FileSnapshot,
  type PreparedEdit,
  type ReadScope,
} from "../operations";
import { allocateBatchId, autoCommitBatch, recordWrite } from "../journal";
import type { ResolvedConfig } from "../config";
import { drainEncodingNotes, notesToSuffix, pushEncodingNote } from "../notify";
import { EditError } from "./diagnostics";
import { formatUpdatedHashlines, planHashlineEdits } from "./hashline";
import { planEdits } from "./plan";
import { parseMultiFilePatch, planHunks } from "./patch";
import { buildEditDiff, resolveEditPath } from "./tool";

export const applyPatchSchema = Type.Object({
  patch: Type.String(),
});

export type ApplyPatchInput = Static<typeof applyPatchSchema>;

export interface ApplyPatchFileResult {
  readonly action: "added" | "updated" | "unchanged" | "deleted" | "moved";
  readonly path: string;
  readonly movedTo?: string;
  readonly diff?: string;
}

export interface ApplyPatchDetails {
  readonly files: readonly ApplyPatchFileResult[];
  readonly batchId?: number;
}

type PreparedPatchOp =
  | {
      readonly kind: "add";
      readonly displayPath: string;
      readonly absPath: string;
      readonly key: string;
      readonly prepared: Awaited<ReturnType<typeof prepareNewFileWrite>>;
    }
  | {
      readonly kind: "delete";
      readonly displayPath: string;
      readonly absPath: string;
      readonly snapshot: FileSnapshot;
    }
  | {
      readonly kind: "update";
      readonly displayPath: string;
      readonly absPath: string;
      readonly prepared: PreparedEdit;
      readonly diff: string;
      readonly isHashline: boolean;
    }
  | {
      readonly kind: "move";
      readonly displayPath: string;
      readonly moveToDisplay: string;
      readonly absPath: string;
      readonly destAbsPath: string;
      readonly destKey: string;
      readonly prepared: PreparedEdit;
      readonly diff: string;
      readonly isHashline: boolean;
    };

async function assertPathAbsent(absPath: string): Promise<void> {
  try {
    await lstat(absPath);
    throw new EditError("INVALID_INPUT", `Destination path already exists: ${absPath}`);
  } catch (e) {
    if (e instanceof EditError) throw e;
    if ((e as { code?: string })?.code !== "ENOENT") {
      throw new EditError("UNSUPPORTED_FILE", `Cannot inspect destination ${absPath}: ${String(e)}`);
    }
  }
}

function plannerForPatchOp(op: Extract<ReturnType<typeof parseMultiFilePatch>[number], { type: "update" }>) {
  if (op.hashlines) {
    return (before: string) =>
      op.hashlines!.length ? planHashlineEdits(before, op.hashlines!) : { before, after: before, ranges: [], changed: false };
  }
  if (op.searchReplace) return (before: string) => planEdits(before, op.searchReplace!);
  return (before: string) => planHunks(before, op.hunks);
}

/** Execute a multi-file patch with all-or-nothing pre-flight validation and deadlock-free path locking. */
export async function executeApplyPatch(
  cwd: string,
  patchText: string,
  scope: ReadScope,
  signal?: AbortSignal,
): Promise<{ text: string; details: ApplyPatchDetails }> {
  checkEditAbort(signal);
  const rawOps = parseMultiFilePatch(patchText);
  const resolvedPaths: string[] = [];
  const resolvedOps = rawOps.map((op) => {
    const absPath = resolveEditPath(op.path, cwd);
    resolvedPaths.push(absPath);
    if (op.type === "update" && op.moveTo) {
      const destAbsPath = resolveEditPath(op.moveTo, cwd);
      resolvedPaths.push(destAbsPath);
      return { op, absPath, destAbsPath };
    }
    return { op, absPath, destAbsPath: undefined };
  });

  // Reject duplicate targets (including case-folded aliases on Windows) before taking locks or mutating anything.
  const seenTargets = new Set<string>();
  for (const { absPath, destAbsPath } of resolvedOps) {
    const k = await canonicalKey(absPath);
    if (seenTargets.has(k)) {
      throw new EditError("INVALID_INPUT", `Patch targets the same path more than once: ${absPath}`);
    }
    seenTargets.add(k);
    if (destAbsPath) {
      const dk = await canonicalKey(destAbsPath);
      if (seenTargets.has(dk)) {
        throw new EditError("INVALID_INPUT", `Patch destination conflicts with another target in the same patch: ${destAbsPath}`);
      }
      seenTargets.add(dk);
    }
  }

  const epoch = scope.epoch;
  return withPathLocks(resolvedPaths, async () => {
    checkEditAbort(signal);
    if (scope.epoch !== epoch) {
      throw new EditError("STALE_PLAN", "Session changed before apply_patch execution.");
    }

    // Phase 1: Validate every file completely in memory and aggregate failures so multi-file errors fix in one turn.
    const staged: PreparedPatchOp[] = [];
    const preflightErrors: { path: string; error: unknown }[] = [];
    for (const { op, absPath, destAbsPath } of resolvedOps) {
      checkEditAbort(signal);
      try {
        if (op.type === "add") {
          await assertPathAbsent(absPath);
          const prepared = await prepareNewFileWrite(absPath, op.content);
          staged.push({ kind: "add", displayPath: op.path, absPath, key: await canonicalKey(absPath), prepared });
        } else if (op.type === "delete") {
          const snapshot = await loadSnapshot(absPath, scope);
          staged.push({ kind: "delete", displayPath: op.path, absPath: snapshot.absPath, snapshot });
        } else if (destAbsPath) {
          await assertPathAbsent(destAbsPath);
          const prepared = await prepareEditWithPlan(absPath, plannerForPatchOp(op), scope);
          const { diff } = buildEditDiff(op.moveTo!, prepared.plan);
          staged.push({
            kind: "move",
            displayPath: op.path,
            moveToDisplay: op.moveTo!,
            absPath: prepared.snapshot.absPath,
            destAbsPath,
            destKey: await canonicalKey(destAbsPath),
            prepared,
            diff,
            isHashline: !!op.hashlines,
          });
        } else {
          const prepared = await prepareEditWithPlan(absPath, plannerForPatchOp(op), scope);
          const { diff } = buildEditDiff(op.path, prepared.plan);
          staged.push({ kind: "update", displayPath: op.path, absPath: prepared.snapshot.absPath, prepared, diff, isHashline: !!op.hashlines });
        }
      } catch (err) {
        preflightErrors.push({ path: op.path, error: err });
      }
    }
    if (preflightErrors.length === 1) throw preflightErrors[0].error;
    if (preflightErrors.length > 1) {
      const first = preflightErrors[0].error;
      const code = first instanceof EditError ? first.code : "INVALID_INPUT";
      const summary = preflightErrors
        .slice(0, 8)
        .map(({ path: p, error }) => `- ${p}: ${error instanceof Error ? error.message : String(error)}`)
        .join("\n");
      const more = preflightErrors.length > 8 ? `\n... (${preflightErrors.length - 8} more file errors)` : "";
      throw new EditError(code, `Pre-flight failed for ${preflightErrors.length} file(s); zero files modified:\n${summary}${more}`);
    }

    // Phase 2: Commit validated changes atomically per file under one shared undo batchId so a single
    // `/charset-undo` reverts the whole patch (including moves and partial commits).
    const batchId = allocateBatchId();
    const results: ApplyPatchFileResult[] = [];
    const summaryLines: string[] = [];
    const committedLabels: string[] = [];
    const autoCommitPaths: string[] = [];
    let autoCommitRule: ResolvedConfig | null = null;
    const trackCommit = (rule: ResolvedConfig | null, ...paths: string[]) => {
      if (rule?.autoCommit) {
        autoCommitRule ??= rule;
        autoCommitPaths.push(...paths);
      }
    };

    try {
      for (const item of staged) {
        checkEditAbort(signal);
        if (item.kind === "update") {
          await commitPlanLocked(item.prepared, scope, epoch, signal, undefined, true, batchId);
          const action = item.prepared.plan.changed ? "updated" : "unchanged";
          results.push({ action, path: item.displayPath, diff: item.diff });
          if (action === "updated") {
            committedLabels.push(`M ${item.displayPath}`);
            trackCommit(item.prepared.snapshot.rule, item.absPath);
          }
          if (item.isHashline && item.prepared.plan.changed) {
            const upd = formatUpdatedHashlines(item.prepared.plan, 8, 400);
            const delta = upd.lineDelta ? ` (Δ${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            summaryLines.push(`M ${item.displayPath}${delta}${upd.lines.length ? "\n  " + upd.lines.join("\n  ") : ""}`);
          } else {
            summaryLines.push(`${action === "updated" ? "M" : "="} ${item.displayPath}`);
          }
        } else if (item.kind === "add") {
          const { plan, g1, bytes, text, bomLen, provenLossless } = item.prepared;
          for (const w of plan.warnings) pushEncodingNote(item.absPath, w);
          if (g1.note) pushEncodingNote(item.absPath, g1.note);
          await mkdir(path.dirname(item.absPath), { recursive: true });
          await atomicReplace(item.absPath, bytes, null, undefined, signal);
          await recordWrite(item.absPath, null, bytes, "add", batchId);
          committedLabels.push(`A ${item.displayPath}`);
          trackCommit(plan.rule, item.absPath);
          if (plan.rule && plan.rule.verifyWrite !== false) {
            const problem = await verifyWritten(item.absPath, bytes, text, g1.encoding, plan.rule, bomLen, provenLossless);
            if (problem) {
              throw new EditError("VERIFY_FAILED", `Post-write verification failed for ${item.displayPath}: ${problem}`, "unknown");
            }
          }
          afterWrite(item.absPath, bytes, scope, item.key, epoch);
          results.push({ action: "added", path: item.displayPath });
          summaryLines.push(`A ${item.displayPath}`);
        } else if (item.kind === "delete") {
          const cur = await readFile(item.absPath).catch(() => null);
          if (!cur?.equals(item.snapshot.raw)) {
            throw new EditError("STALE_PLAN", `Target file changed before deletion: ${item.displayPath}`);
          }
          await unlink(item.absPath);
          await recordWrite(item.absPath, item.snapshot.raw, null, "delete", batchId);
          committedLabels.push(`D ${item.displayPath}`);
          trackCommit(item.snapshot.rule, item.absPath);
          afterWrite(item.absPath, null, scope, item.snapshot.key, epoch);
          results.push({ action: "deleted", path: item.displayPath });
          summaryLines.push(`D ${item.displayPath}`);
        } else {
          // Move: atomically write destination first, verify read-back, record destination add immediately
          // so `/charset-undo b<batchId>` can clean it up if removing the source fails, then remove source.
          const { snapshot, bytes } = item.prepared;
          const curSrc = await readFile(item.absPath).catch(() => null);
          if (!curSrc?.equals(snapshot.raw)) {
            throw new EditError("STALE_PLAN", `Source file changed before move: ${item.displayPath}`);
          }
          await mkdir(path.dirname(item.destAbsPath), { recursive: true });
          await atomicReplace(item.destAbsPath, bytes, null, undefined, signal);
          if (snapshot.rule.verifyWrite !== false) {
            const problem = await verifyWritten(
              item.destAbsPath,
              bytes,
              item.prepared.plan.after,
              snapshot.encoding,
              snapshot.rule,
              snapshot.bomLength,
              true,
            );
            if (problem) {
              throw new EditError("VERIFY_FAILED", `Post-write verification failed for moved destination ${item.moveToDisplay}: ${problem}`, "unknown");
            }
          } else {
            const written = await readFile(item.destAbsPath).catch(() => null);
            if (!written?.equals(bytes)) {
              throw new EditError("VERIFY_FAILED", `Post-write verification failed for moved destination ${item.moveToDisplay}.`, "unknown");
            }
          }
          await recordWrite(item.destAbsPath, null, bytes, "add", batchId);
          afterWrite(item.destAbsPath, bytes, scope, item.destKey, epoch);
          const destLabelIdx = committedLabels.length;
          committedLabels.push(`A ${item.moveToDisplay}`);
          await unlink(item.absPath);
          await recordWrite(item.absPath, snapshot.raw, null, "delete", batchId);
          committedLabels[destLabelIdx] = `R ${item.displayPath} -> ${item.moveToDisplay}`;
          trackCommit(snapshot.rule, item.absPath, item.destAbsPath);
          afterWrite(item.absPath, null, scope, snapshot.key, epoch);
          results.push({ action: "moved", path: item.displayPath, movedTo: item.moveToDisplay, diff: item.diff });
          if (item.isHashline && item.prepared.plan.changed) {
            const upd = formatUpdatedHashlines(item.prepared.plan, 8, 400);
            const delta = upd.lineDelta ? ` (Δ${upd.lineDelta > 0 ? "+" : ""}${upd.lineDelta})` : "";
            summaryLines.push(`R ${item.displayPath} -> ${item.moveToDisplay}${delta}${upd.lines.length ? "\n  " + upd.lines.join("\n  ") : ""}`);
          } else {
            summaryLines.push(`R ${item.displayPath} -> ${item.moveToDisplay}`);
          }
        }
      }
    } catch (error) {
      if (committedLabels.length > 0) {
        const baseMsg = error instanceof Error ? error.message : String(error);
        const code = error instanceof EditError ? error.code : "COMMIT_UNKNOWN";
        throw new EditError(
          code,
          `Partial commit (${committedLabels.join(", ")} already written; use /charset-undo b${batchId} to revert): ${baseMsg}`,
          "unknown",
        );
      }
      throw error;
    }

    if (autoCommitPaths.length > 0 && autoCommitRule) {
      await autoCommitBatch(autoCommitPaths, autoCommitRule, "patch", (note) => pushEncodingNote(autoCommitPaths[0], note));
    }

    const collectedNotes: string[] = [];
    for (const p of resolvedPaths) {
      for (const n of drainEncodingNotes(p)) {
        if (collectedNotes.length < 6 && !collectedNotes.includes(n)) collectedNotes.push(n);
      }
    }
    const suffix = notesToSuffix(collectedNotes);
    return {
      text: `Applied patch to ${results.length} file(s):\n${summaryLines.join("\n")}${suffix}`,
      details: { files: results, ...(committedLabels.length > 0 ? { batchId } : {}) },
    };
  });
}

export function createApplyPatchDefinition(cwd: string, scope: ReadScope): ToolDefinition<typeof applyPatchSchema, ApplyPatchDetails> {
  return {
    name: "apply_patch",
    label: "apply_patch (encoding aware)",
    description:
      "Atomic pre-validated multi-file patch: Codex (*** Begin Patch with Update/Hashline/Add/Delete/Move), Aider S/R, or unified diff.",
    promptSnippet: "Atomic multi-file patch (Codex/Hashline/Aider/diff)",
    parameters: applyPatchSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    renderShell: "self",
    async execute(_toolCallId, params, signal, _onUpdate, ctx): Promise<AgentToolResult<ApplyPatchDetails>> {
      const res = await executeApplyPatch(ctx?.cwd || cwd, params.patch, scope, signal);
      return {
        content: [{ type: "text", text: res.text }],
        details: res.details,
      };
    },
    renderCall(input, theme, context) {
      const pad = "outputPad" in context && typeof context.outputPad === "number" ? context.outputPad : 1;
      const box = new Box(pad, 1, (s) => theme.bg("toolPendingBg", s));
      let targets = "(patch)";
      if (typeof input?.patch === "string" && input.patch.trim()) {
        try {
          const ops = parseMultiFilePatch(input.patch);
          targets = `${ops.length} file(s): ${ops.slice(0, 4).map((o) => o.path).join(", ")}${ops.length > 4 ? ", ..." : ""}`;
        } catch { /* Streaming partial patch: wait for complete arguments. */ }
      }
      box.addChild(new Text(`${theme.fg("toolTitle", theme.bold("apply_patch"))} ${targets}`, 0, 0));
      return box;
    },
    renderResult(result, _options, theme, context) {
      const pad = "outputPad" in context && typeof context.outputPad === "number" ? context.outputPad : 1;
      const box = new Box(pad, 0, (s) => theme.bg(context.isError ? "toolErrorBg" : "toolSuccessBg", s));
      const summary = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
      box.addChild(new Text(summary, 0, 0));
      if (!context.isError && context.expanded && result.details?.files?.length) {
        for (const f of result.details.files) {
          if (!f.diff) continue;
          box.addChild(new Spacer(1));
          let rendered = f.diff;
          try { rendered = renderDiff(f.diff, { filePath: f.movedTo ?? f.path }); } catch { /* Plain text fallback. */ }
          box.addChild(new Text(`${theme.bold(f.movedTo ? `${f.path} -> ${f.movedTo}` : f.path)}\n${rendered}`, 0, 0));
        }
      }
      return box;
    },
  };
}
