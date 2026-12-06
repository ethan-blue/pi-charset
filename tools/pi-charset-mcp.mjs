#!/usr/bin/env node
// Standalone zero-dependency stdio MCP launcher (`pi-charset-mcp`) for Codex, Antigravity, Claude Code, and Cursor.
// Uses Node >= 22.15 built-in `module.registerHooks` + `stripTypeScriptTypes` to run the exact same `src/` core
// with zero build artifacts, zero duplicate logic, and zero Pi SDK installation required.
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SRC_ROOT = path.join(ROOT, "src");

const argv = process.argv.slice(2);
let cwd = process.cwd();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--help" || a === "-h") {
    process.stdout.write(
      [
        "pi-charset-mcp — encoding-safe stdio MCP server (same core as pi-charset)",
        "Usage: pi-charset-mcp [--cwd <dir>]",
        "Tools: charset_read, charset_write, charset_edit, charset_apply_patch, charset_grep, charset_check, charset_fix",
      ].join("\n") + "\n",
    );
    process.exit(0);
  }
  if (a === "--version" || a === "-v") {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    process.stdout.write(`${pkg.version}\n`);
    process.exit(0);
  }
  if (a === "--cwd" && i + 1 < argv.length) {
    cwd = path.resolve(argv[++i]);
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const base = path.resolve(parentDir, specifier);
      if (base.startsWith(SRC_ROOT) && !path.extname(base)) {
        const tsFile = `${base}.ts`;
        if (fs.existsSync(tsFile)) {
          return { url: pathToFileURL(tsFile).href, shortCircuit: true };
        }
        const indexTs = path.join(base, "index.ts");
        if (fs.existsSync(indexTs)) {
          return { url: pathToFileURL(indexTs).href, shortCircuit: true };
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const serverUrl = pathToFileURL(path.join(SRC_ROOT, "mcp", "server.ts")).href;
const { startMcpStdioServer } = await import(serverUrl);
startMcpStdioServer(cwd);
