// Pi `grep` tool adapter wrapping the Pi-independent multi-encoding ripgrep core (`./grep-core`).
import { Type, type Static } from "typebox";
import {
  createGrepToolDefinition,
  type AgentToolResult,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  buildEncodingPasses,
  findRg,
  findRgAsync,
  resetRgCache,
  searchFiles,
  type GrepDetails,
  type SearchResult,
} from "./grep-core";

export { buildEncodingPasses, findRg, findRgAsync, resetRgCache, searchFiles, type GrepDetails, type SearchResult };

export const grepSchema = Type.Object({
  pattern: Type.String(),
  path: Type.Optional(Type.String()),
  glob: Type.Optional(Type.String()),
  ignoreCase: Type.Optional(Type.Boolean()),
  literal: Type.Optional(Type.Boolean()),
  context: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
  hashlines: Type.Optional(Type.Boolean({ description: "Add <line>:<2-hex>| anchors" })),
  filesOnly: Type.Optional(Type.Boolean({ description: "Files + hit counts only" })),
});

export type GrepInput = Static<typeof grepSchema>;

export function createEncodingGrepDefinition(cwd: string): ToolDefinition<typeof grepSchema, GrepDetails> {
  const builtin = createGrepToolDefinition(cwd) as unknown as ToolDefinition<typeof grepSchema, GrepDetails>;

  return {
    name: "grep",
    label: "grep (encoding aware)",
    description: "Search files across UTF-8/GBK/GB18030/CJK encodings. Use filesOnly=true for discovery, hashlines=true for direct edits.",
    promptSnippet: "Multi-encoding search (supports filesOnly, hashlines)",
    parameters: grepSchema,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(
      toolCallId: string,
      params: GrepInput,
      signal: AbortSignal | undefined,
      onUpdate: Parameters<typeof builtin.execute>[3],
      ctx: Parameters<typeof builtin.execute>[4],
    ): Promise<AgentToolResult<GrepDetails>> {
      const res = await searchFiles(ctx?.cwd || cwd, params, signal);
      if (!res) {
        return builtin.execute(toolCallId, params, signal, onUpdate, ctx);
      }
      if (res.status === "failed") {
        throw new Error(res.error || res.text);
      }
      return {
        content: [{ type: "text", text: res.text }],
        details: {
          ...res.details,
          searchedWith: res.searchedWith,
          skippedPasses: res.skippedPasses,
          ...(res.failedPasses.length ? { failedPasses: res.failedPasses } : {}),
        },
      };
    },
    renderCall: builtin.renderCall,
    renderResult: builtin.renderResult,
  };
}
