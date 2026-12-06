#!/usr/bin/env node
// Compiles Pi-independent core + MCP/CLI runtime modules from src/ into pure Node ESM in dist/
// with explicit `.js` relative import specifiers so installed packages under `node_modules/` run
// natively on Node >= 22.19 without runtime TS stripping or custom loader hooks.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const DIST = path.join(ROOT, "dist");

fs.rmSync(DIST, { recursive: true, force: true });

const tscBin = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
if (!fs.existsSync(tscBin)) {
  console.error("[build] TypeScript compiler not found at", tscBin);
  process.exit(1);
}

execFileSync(process.execPath, [tscBin, "-p", path.join(ROOT, "tsconfig.build.json")], {
  cwd: ROOT,
  stdio: "inherit",
});

function resolveJsSpecifier(fromFile, spec) {
  if (!spec.startsWith("./") && !spec.startsWith("../")) return spec;
  if (/\.(?:mjs|cjs|js|json|node)$/.test(spec)) return spec;
  const dir = path.dirname(fromFile);
  const abs = path.resolve(dir, spec);
  if (fs.existsSync(`${abs}.js`)) return `${spec}.js`;
  if (fs.existsSync(path.join(abs, "index.js"))) return `${spec.replace(/\/$/, "")}/index.js`;
  return `${spec}.js`;
}

// Rewrite relative ESM static imports/exports and dynamic import("./...") specifiers to explicit `.js`.
const RE_STATIC = /(\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?)(["'])(\.\.?\/[^"']+)\2/g;
const RE_DYNAMIC = /(\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+)\2(\s*\))/g;

function rewriteDir(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteDir(full);
      continue;
    }
    if (!entry.name.endsWith(".js")) continue;
    const raw = fs.readFileSync(full, "utf8");
    const next = raw
      .replace(RE_STATIC, (_, pre, q, spec) => `${pre}${q}${resolveJsSpecifier(full, spec)}${q}`)
      .replace(RE_DYNAMIC, (_, pre, q, spec, post) => `${pre}${q}${resolveJsSpecifier(full, spec)}${q}${post}`);
    if (next !== raw) fs.writeFileSync(full, next, "utf8");
  }
}

rewriteDir(DIST);
