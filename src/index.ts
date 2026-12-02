import * as path from "node:path";
import * as piHost from "@earendil-works/pi-coding-agent";
import { VERSION, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createBashToolDefinition,
  createLocalBashOperations,
} from "@earendil-works/pi-coding-agent";
import {
  makeReadOperations,
  makeWriteOperations,
  createReadScope,
  clearReadBaselines,
} from "./operations";
import { createEncodingGrepDefinition } from "./grep";
import { createCharsetEditDefinition } from "./edit/tool";
import { clearConfigCache, findNearestConfigSync, shellRuleFor, CONFIG_FILENAME } from "./config";
import { clearClassifyCache } from "./encoding/classify";
import { readPiShellSettings } from "./pi-settings";
import { makeTranscodingShellOperations, _resetOsEncodingCache } from "./shell";
import { systemNoteFor } from "./sysnote";
import { clearEncodingNotes, drainEncodingNotes, drainShellNotes, pushEncodingNote, notesToSuffix } from "./notify";
import { runCharsetInit, runCharsetScan, PRESET_TEMPLATES } from "./scaffold";
import { PLUGIN_VERSION } from "./version";

// Pi 0.84 has the Bash API but does not export a separate PowerShell tool.
const powerShellHost = piHost as typeof piHost & {
  createPowerShellToolDefinition?: typeof createBashToolDefinition;
  createLocalPowerShellOperations?: typeof createLocalBashOperations;
};

type AnyText = { type: "text"; text: string };

export default function (pi: ExtensionAPI) {
  const cwd = process.cwd();

  const scope = createReadScope();
  const read = createReadToolDefinition(cwd);
  pi.registerTool({
    ...read,
    async execute(...args: Parameters<typeof read.execute>) {
      const epoch = scope.epoch;
      let observed: { key: string; version: string } | undefined;
      const notes: string[] = [];
      const call = createReadToolDefinition(cwd, {
        operations: makeReadOperations(
          (key, version) => { observed = { key, version }; },
          (note) => { if (notes.length < 6 && !notes.includes(note)) notes.push(note); },
        ),
      });
      const result = await call.execute(...args);
      if (!args[2]?.aborted && scope.epoch === epoch && observed && result.content.some((part) => part.type === "text")) {
        scope.baselines.set(observed.key, observed.version);
      }
      const suffix = notesToSuffix(notes);
      return suffix ? { ...result, content: [...result.content, { type: "text" as const, text: suffix }] } : result;
    },
  });
  pi.registerTool(createWriteToolDefinition(cwd, { operations: makeWriteOperations(undefined, scope) }));
  pi.registerTool(createCharsetEditDefinition(cwd, scope));

  pi.registerTool(createEncodingGrepDefinition(cwd));

  let notePromise: Promise<string | null> | null = null;
  const noteOnce = () => {
    if (!notePromise) notePromise = systemNoteFor(cwd);
    return notePromise;
  };

  const resetAllCaches = () => {
    clearConfigCache();
    clearEncodingNotes();
    clearReadBaselines(scope);
    clearClassifyCache();
    _resetOsEncodingCache();
    notePromise = null;
  };

  const statusHandler = async (_args: string, ctx: any) => {
    const found = findNearestConfigSync(cwd);
    const cfgFile = found ? (found.configPath ?? path.join(found.configDir, CONFIG_FILENAME)) : null;
    const lines = [
      `pi-charset v${PLUGIN_VERSION}（Pi ${VERSION}）`,
      `cwd: ${cwd}`,
      cfgFile
        ? `配置: ${cfgFile}`
        : `配置: 零配置自适应模式（未放置 ${CONFIG_FILENAME}，按文件字节与同目录上下文自动读写）`,
      "接管: read / write / edit（精确匹配与共享预览）/ grep（多编码搜索）",
      `命令: /charset-status | /charset-scan [--damaged] | /charset-init [--dry-run] [${PRESET_TEMPLATES.join("|")}]`,
    ];
    if (found?.warnings?.length) lines.push(`配置警告: ${found.warnings.join("；")}`);
    lines.push("说明: 若其它扩展注册了同名文件工具，以 Pi 的扩展加载顺序为准（后注册者生效）。");
    const text = lines.join("\n");
    ctx.ui?.notify?.(text, "info");
  };

  pi.registerCommand("charset-status", {
    description: "编码扩展状态：插件与 Pi 版本、cwd、生效模式与接管范围",
    handler: statusHandler,
  });

  pi.registerCommand("charset-init", {
    description: `生成 ${CONFIG_FILENAME} 配置脚手架（支持自动扫描或模板 ${PRESET_TEMPLATES.join("/")}）`,
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetInit(cwd, args);
      if (res.wroteFile) resetAllCaches();
      ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");
    },
  });

  pi.registerCommand("charset-scan", {
    description: "扫描当前工程目录的编码与行尾分布（支持 --damaged 排查历史乱码）",
    handler: async (args: string, ctx: any) => {
      const res = await runCharsetScan(cwd, args);
      ctx.ui?.notify?.(res.text, res.ok ? "info" : "warning");
    },
  });

  // Register custom bash/powershell tools only when transcodeBash is explicitly enabled in the nearest config.
  const shellRule = shellRuleFor(cwd);
  if (shellRule) {
    const shell = readPiShellSettings(cwd);
    pi.registerTool(
      createBashToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(createLocalBashOperations(), shellRule) as never,
        ...(shell.shellPath ? { shellPath: shell.shellPath } : {}),
        ...(shell.shellCommandPrefix ? { commandPrefix: shell.shellCommandPrefix } : {}),
      }),
    );
    if (powerShellHost.createPowerShellToolDefinition && powerShellHost.createLocalPowerShellOperations) {
      pi.registerTool(powerShellHost.createPowerShellToolDefinition(cwd, {
        operations: makeTranscodingShellOperations(powerShellHost.createLocalPowerShellOperations(), shellRule) as never,
      }));
    }
    for (const w of shellRule.warnings) pushEncodingNote(cwd, w);
  }

  pi.on("session_start", async () => {
    resetAllCaches();
  });
  pi.on("resources_discover", async (event) => {
    if (event.reason === "reload") {
      resetAllCaches();
    }
  });

  pi.on("before_agent_start", async (event) => {
    const note = await noteOnce();
    if (!note) return undefined;
    return { systemPrompt: event.systemPrompt + "\n\n" + note };
  });

  pi.on("tool_result", async (event, ctx) => {
    const name = event.toolName;
    if (name === "bash" || name === "powershell") {
      const sn = drainShellNotes();
      if (sn.length === 0) return undefined;
      for (const n of sn) ctx.ui?.notify?.(n, "info");
      if (event.isError) return undefined;
      const suffix = notesToSuffix(sn);
      const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
      return { content: [...content, { type: "text", text: suffix }] };
    }
    if (name !== "edit" && name !== "write") return undefined;
    const input = (event.input ?? {}) as Record<string, unknown>;
    const rel = typeof input.path === "string" ? input.path : typeof input.file_path === "string" ? input.file_path : null;
    if (!rel) return undefined;
    const abs = path.isAbsolute(rel) ? rel : path.resolve(cwd, rel);
    const notes = drainEncodingNotes(abs);
    if (notes.length === 0) return undefined;
    for (const n of notes) ctx.ui?.notify?.(n, "info");
    if (event.isError) return undefined;
    const suffix = notesToSuffix(notes);
    if (!suffix) return undefined;
    const content = (event.content ?? []) as (AnyText | { type: "image"; data: string; mimeType: string })[];
    return { content: [...content, { type: "text", text: suffix }] };
  });
}
