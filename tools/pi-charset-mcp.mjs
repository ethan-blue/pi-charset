#!/usr/bin/env node
// Standalone stdio MCP launcher (`pi-charset-mcp`) for Codex, Antigravity, Claude Code, and Cursor.
// Runs directly on compiled standard ESM in `dist/` (works cleanly when installed under `node_modules/`
// with no runtime TypeScript stripping or external MCP SDK dependency).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST_ROOT = path.join(ROOT, "dist");
const SRC_ROOT = path.join(ROOT, "src");

const envBool = (name) => {
  const v = (process.env[name] ?? "").trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
};

function failArg(msg) {
  process.stderr.write(`[pi-charset-mcp] ${msg}\nRun "pi-charset-mcp --help" for usage.\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let cwd = process.cwd();
let clientName;
const rawEnvEol = (process.env.PI_CHARSET_EOL ?? "").trim();
if (rawEnvEol && !/^(CRLF|LF)$/i.test(rawEnvEol)) {
  failArg(`Invalid PI_CHARSET_EOL="${rawEnvEol}". Expected CRLF or LF.`);
}
const defaults = {
  sourceEncoding: process.env.PI_CHARSET_ENCODING?.trim() || undefined,
  writeEncoding: process.env.PI_CHARSET_WRITE_ENCODING?.trim() || undefined,
  newFileLineEnding: rawEnvEol ? rawEnvEol.toUpperCase() : undefined,
  preferSourceOverUtf8: envBool("PI_CHARSET_PREFER_LEGACY"),
  hashlines: envBool("PI_CHARSET_HASHLINES"),
  autoCommit: envBool("PI_CHARSET_AUTO_COMMIT"),
  unmappable: process.env.PI_CHARSET_UNMAPPABLE?.trim() || undefined,
  locale: process.env.PI_CHARSET_LOCALE?.trim() || undefined,
};

function requireValue(flag, i) {
  if (i + 1 >= argv.length || argv[i + 1].startsWith("-")) {
    failArg(`Missing value for ${flag}.`);
  }
  return argv[i + 1];
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--help" || a === "-h") {
    process.stdout.write(
      [
        "pi-charset-mcp — zero-config encoding-safe stdio MCP server (no .pi-charset.json required)",
        "Usage: pi-charset-mcp [options]",
        "Options:",
        "  --cwd <dir>              Default workspace root (default: current directory)",
        "  --encoding <enc>         Default encoding when no .pi-charset.json exists (e.g. GBK, GB18030)",
        "  --write-encoding <enc>   Default write encoding override",
        "  --eol <CRLF|LF>          Default line-ending style for new files",
        "  --prefer-legacy          Prefer --encoding over BOM-less UTF-8 when bytes satisfy both (use with care on mixed repos)",
        "  --hashlines              Enable <line>:<2-hex>| Hashline anchors on read/grep by default",
        "  --auto-commit            Opt-in path-limited git commit after verified writes",
        "  --unmappable <mode>      Gate 1 strategy: error | escape | drop-to-gb18030",
        "  --locale <auto|en|zh-CN> Diagnostic language",
        "  -v, --version            Print version and exit",
        "  -h, --help               Show this help message",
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
  if (a === "--cwd") { cwd = path.resolve(requireValue(a, i)); i++; }
  else if (a === "--client") { clientName = requireValue(a, i); i++; }
  else if (a === "--encoding") { defaults.sourceEncoding = requireValue(a, i); i++; }
  else if (a === "--write-encoding") { defaults.writeEncoding = requireValue(a, i); i++; }
  else if (a === "--eol") {
    const eol = requireValue(a, i).toUpperCase();
    i++;
    if (eol !== "CRLF" && eol !== "LF") failArg(`Invalid --eol "${eol}". Expected CRLF or LF.`);
    defaults.newFileLineEnding = eol;
  }
  else if (a === "--prefer-legacy") defaults.preferSourceOverUtf8 = true;
  else if (a === "--hashlines") defaults.hashlines = true;
  else if (a === "--auto-commit") defaults.autoCommit = true;
  else if (a === "--unmappable") {
    const u = requireValue(a, i);
    i++;
    if (!["error", "escape", "drop-to-gb18030"].includes(u)) failArg(`Invalid --unmappable "${u}".`);
    defaults.unmappable = u;
  }
  else if (a === "--locale") {
    const l = requireValue(a, i);
    i++;
    if (!["auto", "en", "zh-CN"].includes(l)) failArg(`Invalid --locale "${l}".`);
    defaults.locale = l;
  }
  else failArg(`Unknown option: ${a}`);
}

const distServer = path.join(DIST_ROOT, "mcp", "server.js");
const distConfig = path.join(DIST_ROOT, "config.js");

let setRuntimeDefaults;
let startMcpStdioServer;

if (fs.existsSync(distServer) && fs.existsSync(distConfig)) {
  ({ setRuntimeDefaults } = await import(pathToFileURL(distConfig).href));
  ({ startMcpStdioServer } = await import(pathToFileURL(distServer).href));
} else if (!ROOT.split(path.sep).includes("node_modules") && fs.existsSync(path.join(SRC_ROOT, "mcp", "server.ts"))) {
  // Unbuilt local source checkout fallback (never used when installed under node_modules/).
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        const base = path.resolve(parentDir, specifier);
        if (base.startsWith(SRC_ROOT) && !path.extname(base)) {
          if (fs.existsSync(`${base}.ts`)) return { url: pathToFileURL(`${base}.ts`).href, shortCircuit: true };
          const idx = path.join(base, "index.ts");
          if (fs.existsSync(idx)) return { url: pathToFileURL(idx).href, shortCircuit: true };
        }
      }
      return nextResolve(specifier, context);
    },
  });
  ({ setRuntimeDefaults } = await import(pathToFileURL(path.join(SRC_ROOT, "config.ts")).href));
  ({ startMcpStdioServer } = await import(pathToFileURL(path.join(SRC_ROOT, "mcp", "server.ts")).href));
} else {
  process.stderr.write(`[pi-charset-mcp] Compiled runtime missing at ${distServer}. Run "npm run build" or reinstall pi-charset.\n`);
  process.exit(1);
}

setRuntimeDefaults(defaults);
startMcpStdioServer(cwd, clientName ? { client: clientName } : undefined);
