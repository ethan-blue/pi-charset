#!/usr/bin/env node
// Standalone zero-dependency stdio MCP launcher (`pi-charset-mcp`) for Codex, Antigravity, Claude Code, and Cursor.
// Works 100% with ZERO `.pi-charset.json` files (zero-config adaptive mode by default), and accepts optional CLI flags
// or `PI_CHARSET_*` environment variables when you want to pin encoding/EOL defaults without adding JSON files to a repo.
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const SRC_ROOT = path.join(ROOT, "src");

const envBool = (name) => {
  const v = (process.env[name] ?? "").trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
};

const argv = process.argv.slice(2);
let cwd = process.cwd();
const defaults = {
  sourceEncoding: process.env.PI_CHARSET_ENCODING?.trim() || undefined,
  writeEncoding: process.env.PI_CHARSET_WRITE_ENCODING?.trim() || undefined,
  newFileLineEnding: /^(CRLF|LF)$/i.test(process.env.PI_CHARSET_EOL ?? "")
    ? process.env.PI_CHARSET_EOL.trim().toUpperCase()
    : undefined,
  preferSourceOverUtf8: envBool("PI_CHARSET_PREFER_LEGACY"),
  hashlines: envBool("PI_CHARSET_HASHLINES"),
  autoCommit: envBool("PI_CHARSET_AUTO_COMMIT"),
  unmappable: process.env.PI_CHARSET_UNMAPPABLE?.trim() || undefined,
  locale: process.env.PI_CHARSET_LOCALE?.trim() || undefined,
};

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--help" || a === "-h") {
    process.stdout.write(
      [
        "pi-charset-mcp — zero-config encoding-safe stdio MCP server (no .pi-charset.json required)",
        "Usage: pi-charset-mcp [options]",
        "Options:",
        "  --cwd <dir>              Default workspace root (default: current directory)",
        "  --encoding <enc>         Optional default encoding when no .pi-charset.json exists (e.g. GBK, GB18030)",
        "  --write-encoding <enc>   Optional write encoding override",
        "  --eol <CRLF|LF>          Optional line-ending style for new files",
        "  --prefer-legacy          Prefer --encoding over BOM-less UTF-8 on tiny colliding GBK headers",
        "  --hashlines              Enable <line>:<2-hex>| Hashline anchors on read/grep by default",
        "  --auto-commit            Opt-in path-limited git commit after verified writes",
        "  --unmappable <mode>      Gate 1 strategy: error | escape | drop-to-gb18030",
        "  --locale <auto|en|zh-CN> Diagnostic language",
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
  if (a === "--cwd" && i + 1 < argv.length) cwd = path.resolve(argv[++i]);
  else if (a === "--encoding" && i + 1 < argv.length) defaults.sourceEncoding = argv[++i];
  else if (a === "--write-encoding" && i + 1 < argv.length) defaults.writeEncoding = argv[++i];
  else if (a === "--eol" && i + 1 < argv.length) {
    const eol = argv[++i].toUpperCase();
    if (eol === "CRLF" || eol === "LF") defaults.newFileLineEnding = eol;
  }
  else if (a === "--prefer-legacy") defaults.preferSourceOverUtf8 = true;
  else if (a === "--hashlines") defaults.hashlines = true;
  else if (a === "--auto-commit") defaults.autoCommit = true;
  else if (a === "--unmappable" && i + 1 < argv.length) defaults.unmappable = argv[++i];
  else if (a === "--locale" && i + 1 < argv.length) defaults.locale = argv[++i];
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

const configUrl = pathToFileURL(path.join(SRC_ROOT, "config.ts")).href;
const { setRuntimeDefaults } = await import(configUrl);
setRuntimeDefaults(defaults);

const serverUrl = pathToFileURL(path.join(SRC_ROOT, "mcp", "server.ts")).href;
const { startMcpStdioServer } = await import(serverUrl);
startMcpStdioServer(cwd);
