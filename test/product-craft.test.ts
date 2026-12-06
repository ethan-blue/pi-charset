// Tests for P0/P1/P2 product craft & performance upgrades:
// - Nanosecond-stamped decoded-read cache & invalidation
// - Unified structured error codes, locale="en"|"zh-CN", Gate 1 @L<line>:<col> + typographic fix hints
// - /charset-explain, /charset-normalize-eol, /charset-convert (with /charset-undo & --dry-run)
// - Non-UTF-8 read metadata badge, outline exact [..endLine] ranges + pagination
// - apply_patch aggregated multi-file pre-flight diagnostics
// - Zero-config parent-directory fallback for empty subdirectories
// - Force-declared single-byte encoding grep (windows-1252)
// - schema/pi-charset.schema.json + tools/pi-charset-cli.mjs CI/pre-commit gate & project hints
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import iconv from "iconv-lite";
import register from "../src/index";
import { clearConfigCache, inferAdaptiveRuleAsync } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";
import { clearEncodingNotes } from "../src/notify";
import { clearJournal, undoWrite } from "../src/journal";
import {
  clearDecodedReadCache,
  clearReadBaselines,
  createReadScope,
  decodedReadCacheStats,
  makeReadOperations,
  makeWriteOperations,
} from "../src/operations";
import { buildFileOutline } from "../src/read-view";
import { executeApplyPatch } from "../src/edit/apply-patch";
import { lineHash } from "../src/edit/hashline";
import { searchFiles } from "../src/grep";
import {
  convertFileEncoding,
  detectProjectHints,
  explainFileEncoding,
  normalizeFileLineEndings,
} from "../src/maintenance";

const REPO_ROOT = process.cwd();
const CLI_PATH = resolve(REPO_ROOT, "tools", "pi-charset-cli.mjs");
const SCHEMA_PATH = resolve(REPO_ROOT, "schema", "pi-charset.schema.json");

let dir: string;
const prevCwd = process.cwd();

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearDecodedReadCache();
  clearEncodingNotes();
  clearJournal();
  clearReadBaselines();
  dir = mkdtempSync(join(tmpdir(), "charset-craft-"));
});

afterEach(() => {
  process.chdir(prevCwd);
  rmSync(dir, { recursive: true, force: true });
});

describe("Performance engine: nanosecond-stamped decoded-read cache", () => {
  it("reuses decoded buffer on unchanged >=64KB GBK reads and invalidates cleanly on write", async () => {
    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const scope = createReadScope();
    const p = join(dir, "large.c");
    const body = "// 中文注释与控制循环\r\nint x = 1;\r\n".repeat(3000); // >90 KB
    writeFileSync(p, iconv.encode(body, "GBK"));

    const observed: string[] = [];
    const metas: string[] = [];
    const ops = makeReadOperations(
      (_k, h) => observed.push(h),
      undefined,
      (m) => metas.push(`${m.encoding}:${m.lineEnding}`),
    );
    const b1 = await ops.readFile(p);
    expect(decodedReadCacheStats().entries).toBe(1);
    const b2 = await ops.readFile(p);
    expect(b2).toBe(b1); // Zero-copy cache hit!
    expect(observed[0]).toBe(observed[1]);
    expect(metas).toEqual(["GBK:CRLF", "GBK:CRLF"]);

    // Writing through pi-charset invalidates the decoded-read cache immediately.
    const w = makeWriteOperations(undefined, scope);
    await w.writeFile(p, "// 已修改\r\nint x = 2;\r\n");
    expect(decodedReadCacheStats().entries).toBe(0);
    const b3 = await ops.readFile(p);
    expect(b3.toString("utf8")).toContain("已修改");
  });
});

describe("P0: Structured error codes, locale, Gate 1 line:col + typographic suggestions, and recovery commands", () => {
  it("reports [GATE1_UNMAPPABLE; not_applied] with @L<line>:<col> and safe ASCII replacement hints in zh-CN and en", async () => {
    const cfgPath = join(dir, ".pi-charset.json");
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    const scope = createReadScope();
    const w = makeWriteOperations(undefined, scope);
    const p = join(dir, "a.c");
    writeFileSync(p, iconv.encode("int a = 1;\r\n", "GBK"));

    // zh-CN (default)
    await expect(w.writeFile(p, "int a = 1;\n// status: ✓ done\n")).rejects.toThrow(
      /\[GATE1_UNMAPPABLE; not_applied\].*U\+2713 @L2:12 \(try "\[OK\]"\)/,
    );

    // en locale
    writeFileSync(cfgPath, JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", locale: "en" }));
    clearConfigCache();
    await expect(w.writeFile(p, "int a = 1;\n// status: ✓ done\n")).rejects.toThrow(
      /\[GATE1_UNMAPPABLE; not_applied\] Refused to write.*U\+2713 @L2:12 \(try "\[OK\]"\)/,
    );
  });

  it("explains file rules with project hints, normalizes mixed EOLs, and converts encoding with Gate 1 & /charset-undo", async () => {
    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
    writeFileSync(join(dir, ".editorconfig"), "root = true\n[*]\ncharset = gbk\nend_of_line = crlf\n");
    writeFileSync(join(dir, ".gitattributes"), "*.c working-tree-encoding=GBK eol=crlf\n");
    writeFileSync(join(dir, "pom.xml"), "<project><properties><project.build.sourceEncoding>GBK</project.build.sourceEncoding></properties></project>");
    writeFileSync(join(dir, "CMakeLists.txt"), "add_compile_options(/source-charset:gbk)\n");

    const hints = detectProjectHints(dir);
    expect(hints.map((h) => h.source)).toEqual([".editorconfig", ".gitattributes", "pom.xml", "CMakeLists.txt"]);

    const scope = createReadScope();
    const mixedPath = join(dir, "mixed.c");
    const origMixed = iconv.encode("// 中文第一行\r\nint x = 1;\n// 中文第三行\r\n", "GBK");
    writeFileSync(mixedPath, origMixed);

    // 1. /charset-explain surfaces MIXED EOL + config + project hints
    const exp = await explainFileEncoding(mixedPath, dir);
    expect(exp.ok).toBe(true);
    expect(exp.text).toContain("MIXED");
    expect(exp.text).toContain(".editorconfig");

    // 2. Write fails with [MIXED_EOL; not_applied] pointing to /charset-normalize-eol
    const w = makeWriteOperations(undefined, scope);
    await expect(w.writeFile(mixedPath, "x\n")).rejects.toThrow(/\[MIXED_EOL; not_applied\].*charset-normalize-eol/);

    // 3. Dry-run does not mutate disk; real normalize fixes EOL while preserving exact GBK bytes
    const dryNorm = await normalizeFileLineEndings(mixedPath, "CRLF", scope, true);
    expect(dryNorm.ok).toBe(true);
    expect(readFileSync(mixedPath).equals(origMixed)).toBe(true);

    const norm = await normalizeFileLineEndings(mixedPath, "CRLF", scope, false);
    expect(norm.ok && norm.changed).toBe(true);
    const expectedCrlf = iconv.encode("// 中文第一行\r\nint x = 1;\r\n// 中文第三行\r\n", "GBK");
    expect(readFileSync(mixedPath).equals(expectedCrlf)).toBe(true);

    // 4. Controlled /charset-convert GBK -> UTF-8 with BOM (and undo restores exact GBK CRLF!)
    const conv = await convertFileEncoding(mixedPath, "UTF-8", scope, { bom: true });
    expect(conv.ok && conv.changed).toBe(true);
    expect(readFileSync(mixedPath).equals(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("// 中文第一行\r\nint x = 1;\r\n// 中文第三行\r\n", "utf8")]))).toBe(true);

    // Gate 1 rejects lossy UTF-8 -> GBK conversion with @L<line>:<col>
    const emojiPath = join(dir, "emoji.txt");
    writeFileSync(emojiPath, "ok\nstatus: ✓\n", "utf8");
    await expect(convertFileEncoding(emojiPath, "GBK", scope)).rejects.toThrow(/\[GATE1_UNMAPPABLE; not_applied\].*@L2:9/);

    // /charset-undo unwinds convert -> GBK CRLF, then unwinds normalize -> original mixed bytes
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(mixedPath).equals(expectedCrlf)).toBe(true);
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    expect(readFileSync(mixedPath).equals(origMixed)).toBe(true);
  });
});

describe("P1: Outline ranges/pagination, aggregated apply_patch diagnostics, parent fallback, single-byte grep, CLI gate", () => {
  it("emits exact [..endLine] ranges for multi-line C/Python symbols and paginates >250 symbols via offset/limit", () => {
    const cSrc = [
      "int alpha(int x) {",
      "  return x + 1;",
      "}",
      "",
      "void beta(void) {",
      "  int y = 2;",
      "  (void)y;",
      "}",
    ].join("\n");
    const cOut = buildFileOutline(cSrc, "mod.c");
    expect(cOut.text).toContain("int alpha(int x) {  [..3]");
    expect(cOut.text).toContain("void beta(void) {  [..8]");

    const pySrc = ["class App:", "    def run(self):", "        return 1", "", "def main():", "    return 0"].join("\n");
    const pyOut = buildFileOutline(pySrc, "app.py");
    expect(pyOut.text).toContain("class App:  [..3]");
    expect(pyOut.text).toContain("    def run(self):  [..3]");
    expect(pyOut.text).toContain("def main():  [..6]");

    // Pagination on a 300-function C file
    const many: string[] = [];
    for (let i = 0; i < 300; i++) {
      many.push(`int fn_${i}(void) {`, `  return ${i};`, `}`);
    }
    const page1 = buildFileOutline(many.join("\n"), "huge.c", { limit: 10 });
    expect(page1.symbols).toBe(300);
    expect(page1.text).toContain("fn_0");
    expect(page1.text).toContain("fn_9");
    expect(page1.text).not.toContain("fn_10");
    expect(page1.text).toContain("pass offset=");

    const page2 = buildFileOutline(many.join("\n"), "huge.c", { offset: 895, limit: 10 });
    expect(page2.text).toContain("fn_298");
    expect(page2.text).toContain("fn_299");
  });

  it("surfaces details.charset & outline encoding badge for non-UTF-8 files while staying silent on plain UTF-8/LF", async () => {
    process.chdir(dir);
    const tools = new Map<string, any>();
    register({ registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {}, on: () => {} } as never);

    const gbk = join(dir, "driver.c");
    writeFileSync(gbk, iconv.encode("int init_motor(void) { // 电机初始化\r\n  return 0;\r\n}\r\n", "GBK"));
    const u8 = join(dir, "clean.ts");
    writeFileSync(u8, "export function ok() {\n  return 1;\n}\n", "utf8");

    const rGbk = await tools.get("read").execute("r1", { path: gbk, outline: true });
    expect(rGbk.content[0].text).toContain("GBK · CRLF");
    expect(rGbk.details?.charset?.encoding).toBe("GBK");
    expect(rGbk.details?.charset?.lineEnding).toBe("CRLF");

    const rU8 = await tools.get("read").execute("r2", { path: u8, outline: true });
    expect(rU8.content[0].text).not.toContain("GBK");
    expect(rU8.details).toBeUndefined();
  });

  it("aggregates pre-flight failures across multiple files in apply_patch with zero disk mutations", async () => {
    const scope = createReadScope();
    const f1 = join(dir, "a.c");
    const f2 = join(dir, "b.c");
    const orig1 = Buffer.from("int a = 1;\n", "utf8");
    const orig2 = Buffer.from("int b = 2;\n", "utf8");
    writeFileSync(f1, orig1);
    writeFileSync(f2, orig2);

    const badPatch = [
      "*** Begin Patch",
      "*** Hashline File: a.c",
      "@replace 1:00",
      "int a = 10;",
      "*** Update File: b.c",
      "@@",
      "-int b = 999;",
      "+int b = 20;",
      "*** End Patch",
    ].join("\n");

    let msg = "";
    try {
      await executeApplyPatch(dir, badPatch, scope);
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("Pre-flight failed for 2 file(s)");
    expect(msg).toContain("- a.c:");
    expect(msg).toContain("- b.c:");
    expect(readFileSync(f1).equals(orig1)).toBe(true);
    expect(readFileSync(f2).equals(orig2)).toBe(true);
  });

  it("inherits parent directory GBK/CRLF encoding in zero-config mode when creating files in a brand-new empty subdirectory", async () => {
    writeFileSync(join(dir, "main.c"), iconv.encode("// 主控固件入口\r\nint main() { return 0; }\r\n", "GBK"));
    const newSubFile = join(dir, "Drivers", "IMU", "imu.c");
    const rule = await inferAdaptiveRuleAsync(newSubFile, null);
    expect(rule.sourceEncoding).toBe("GBK");
    expect(rule.newFileLineEnding).toBe("CRLF");
  });

  it("searches force-declared windows-1252 files for European non-ASCII literals via grep", async () => {
    writeFileSync(
      join(dir, ".pi-charset.json"),
      JSON.stringify({
        sourceEncoding: "UTF-8",
        overrides: [{ pattern: "*.properties", encoding: "windows-1252", force: true }],
      }),
    );
    writeFileSync(join(dir, "messages_de.properties"), iconv.encode("greeting=Grüße aus München\r\n", "windows-1252"));
    const res = await searchFiles(dir, { pattern: "Grüße", literal: true });
    expect(res?.text).toContain("messages_de.properties:1: greeting=Grüße aus München");
  });

  it("validates schema/pi-charset.schema.json and runs pi-charset CLI check gate on compliant & violating repos", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    expect(schema.properties.sourceEncoding).toBeDefined();
    expect(schema.properties.shellGuard.enum).toEqual(["block", "warn", "off"]);
    expect(schema.properties.locale.enum).toEqual(["auto", "en", "zh-CN"]);

    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", newFileLineEnding: "CRLF" }));
    writeFileSync(join(dir, "ok.c"), iconv.encode("// 合法 GBK\r\nint x = 1;\r\n", "GBK"));

    const okOut = execFileSync(process.execPath, [CLI_PATH, "check", dir, "--strict-eol", "--json"], { encoding: "utf8" });
    expect(JSON.parse(okOut).ok).toBe(true);

    // Introduce mixed EOL violation -> CLI must exit non-zero and report MIXED_EOL
    writeFileSync(join(dir, "bad.c"), iconv.encode("// 混合换行\r\nint y = 2;\n", "GBK"));
    let failJson = "";
    let exitCode = 0;
    try {
      execFileSync(process.execPath, [CLI_PATH, "check", dir, "--json"], { encoding: "utf8" });
    } catch (e: any) {
      exitCode = e.status ?? 1;
      failJson = String(e.stdout ?? "");
    }
    expect(exitCode).toBe(1);
    const parsed = JSON.parse(failJson);
    expect(parsed.ok).toBe(false);
    expect(parsed.violations.some((v: { code: string; file: string }) => v.code === "MIXED_EOL" && v.file === "bad.c")).toBe(true);
  });
});
