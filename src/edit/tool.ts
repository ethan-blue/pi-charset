import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Box, Spacer, Text } from "@earendil-works/pi-tui";
import { createEditToolDefinition, generateDiffString, generateUnifiedPatch, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  checkEditAbort, prepareEdit, commitPlanLocked, withPathLock, type ReadScope,
} from "../operations";
import { renderEditPreview, type PreviewState } from "../edit-preview";
import type { PlannedText } from "./plan";
import { EditError, lineAt } from "./diagnostics";

function resolveEditPath(input: string, cwd: string): string {
  let file = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32") {
    const drive = file.includes("\\") ? null : file.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) file = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (file === "~") file = homedir();
  else if (file.startsWith("~/") || (process.platform === "win32" && file.startsWith("~\\"))) {
    file = path.join(homedir(), file.slice(2));
  }
  if (file.startsWith("file://")) file = fileURLToPath(file);
  if (!file.trim()) throw new EditError("INVALID_INPUT", "A file path is required.");
  return path.resolve(cwd, file);
}

const MAX_PREVIEWS = 8;
const DISPLAY_LIMIT = 32 * 1024;
const normalize = (text: string) => text.replace(/\r\n/g, "\n");

export function buildEditDiff(file: string, plan: PlannedText) {
  if (!plan.changed) return { diff: "", patch: "", firstChangedLine: undefined };
  const touched = plan.ranges.reduce((total, range) => total + range.end - range.start + range.text.length, 0);
  if (touched > DISPLAY_LIMIT) {
    return { diff: "Diff omitted: edited text exceeds display limit.", patch: "",
      firstChangedLine: lineAt(plan.before, plan.ranges[0].start) };
  }
  const before = normalize(plan.before);
  const after = normalize(plan.after);
  const result = generateDiffString(before, after);
  const patch = generateUnifiedPatch(file, before, after);
  return {
    diff: result.diff.length <= DISPLAY_LIMIT ? result.diff : "Diff omitted: exceeds display limit.",
    patch: patch.length <= DISPLAY_LIMIT ? patch : "",
    firstChangedLine: result.firstChangedLine,
  };
}

export function createCharsetEditDefinition(cwd: string, scope: ReadScope) {
  const host = createEditToolDefinition(cwd);
  type Input = Parameters<typeof host.execute>[1];
  function prepare(input: unknown): Input {
    const copy = input && typeof input === "object" ? { ...input } as Record<string, unknown> : input;
    if (copy && typeof copy === "object" && "file_path" in copy && !("path" in copy)) {
      Object.assign(copy, { path: copy.file_path });
    }
    return (host.prepareArguments?.(copy) ?? copy) as Input;
  }
  async function compute(absolutePath: string, input: Input) {
    const prepared = await prepareEdit(absolutePath, input.edits, scope);
    return { prepared, ...buildEditDiff(input.path, prepared.plan) };
  }
  type PreviewEntry = { key: string; epoch: number; result: ReturnType<typeof compute> };
  const previews = new Map<string, PreviewEntry>();
  const executed = new WeakSet<object>();
  const keyFor = (absolutePath: string, input: Input) => JSON.stringify([absolutePath, input.edits]);
  return {
    ...host,
    prepareArguments: prepare,
    async execute(toolCallId, input, signal, _onUpdate, context) {
      checkEditAbort(signal);
      const args = prepare(input);
      if (typeof args?.path !== "string") throw new EditError("INVALID_INPUT", "A file path is required.");
      const target = resolveEditPath(args.path, context?.cwd || cwd);
      const key = keyFor(target, args);
      const cached = previews.get(toolCallId);
      previews.delete(toolCallId);
      const epoch = scope.epoch;
      return withPathLock(target, async () => {
        checkEditAbort(signal);
        if (scope.epoch !== epoch || (cached?.key === key && cached.epoch !== epoch)) {
          throw new EditError("STALE_PLAN", "Session changed before execution; start a new edit.");
        }
        const { prepared, diff, patch, firstChangedLine } = cached?.key === key
          ? await cached.result : await compute(target, args);
        await commitPlanLocked(prepared, scope, epoch, signal);
        const status = prepared.plan.changed ? "applied" : "unchanged";
        return {
          content: [{ type: "text", text: status === "applied"
            ? `Successfully replaced ${prepared.plan.ranges.length} block(s) in ${args.path}.`
            : `No changes needed in ${args.path}; file was not rewritten.` }],
          details: { diff, patch, firstChangedLine, status, editCount: prepared.plan.ranges.length },
        };
      });
    },
    renderCall(input, theme, context) {
      const args = prepare(input);
      let target: string | undefined;
      if (typeof args?.path === "string") {
        try { target = resolveEditPath(args.path, context.cwd || cwd); } catch { /* Execute reports invalid paths. */ }
      }
      const key = target && Array.isArray(args.edits) && args.edits.length > 0 ? keyFor(target, args) : undefined;
      return renderEditPreview(args?.path, key, async () => {
        if (executed.has(context.state) || !context.toolCallId ||
          (!previews.has(context.toolCallId) && previews.size >= MAX_PREVIEWS)) return {};
        const result = compute(target!, args);
        previews.set(context.toolCallId, { key: key!, epoch: scope.epoch, result });
        try {
          return { diff: (await result).diff };
        } catch (error) {
          return { error: error instanceof Error ? error.message : String(error) };
        }
      }, theme, context);
    },
    renderResult(result, _options, theme, context) {
      executed.add(context.state);
      previews.delete(context.toolCallId);
      if (!context.isPartial) {
        const state = context.state;
        state.revision = (state.revision ?? 0) + 1;
        state.pending = false;
        state.preview = context.isError ? undefined : { diff: result.details?.diff };
      }
      const pad = "outputPad" in context && typeof context.outputPad === "number" ? context.outputPad : 1;
      const box = new Box(pad, 0, (text) => theme.bg(context.isError ? "toolErrorBg" : "toolSuccessBg", text));
      const summary = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
      box.addChild(new Text(summary, 0, 0));
      if (!context.isError && context.expanded && result.details?.diff) {
        box.addChild(new Spacer(1));
        box.addChild(new Text(result.details.diff, 0, 0));
      }
      return box;
    },
  } satisfies ToolDefinition<typeof host.parameters, Parameters<NonNullable<typeof host.renderResult>>[0]["details"], PreviewState>;
}
