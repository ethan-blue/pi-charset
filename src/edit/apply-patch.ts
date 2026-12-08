// Pi `apply_patch` tool adapter wrapping the Pi-independent core (`./apply-patch-core`).
import { Type, type Static } from "typebox";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { renderDiff, type AgentToolResult, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ReadScope } from "../operations";
import {
  executeApplyPatch as executeApplyPatchCore,
  type ApplyPatchDetails,
  type ApplyPatchFileResult,
} from "./apply-patch-core";
import { parseMultiFilePatch } from "./patch";
import { buildEditDiff } from "./tool";

export type { ApplyPatchDetails, ApplyPatchFileResult };

export const applyPatchSchema = Type.Object({
  patch: Type.String(),
});

export type ApplyPatchInput = Static<typeof applyPatchSchema>;

export async function executeApplyPatch(
  cwd: string,
  patchText: string,
  scope: ReadScope,
  signal?: AbortSignal,
): Promise<{ text: string; details: ApplyPatchDetails }> {
  return executeApplyPatchCore(cwd, patchText, scope, signal, (p, plan) => buildEditDiff(p, plan).diff);
}

export function createApplyPatchDefinition(cwd: string, scope: ReadScope): ToolDefinition<typeof applyPatchSchema, ApplyPatchDetails> {
  return {
    name: "apply_patch",
    label: "apply_patch (encoding aware)",
    description:
      "Atomic pre-validated multi-file patch: Codex (*** Begin Patch with Update/Hashline/Add/Delete/Move), Aider S/R, or unified diff.",
    promptSnippet: "Preflighted multi-file patch (Codex/Hashline/Aider/diff)",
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
