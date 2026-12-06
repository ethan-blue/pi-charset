// End-to-end tests for:
// 1. Standalone zero-dependency stdio MCP server (`tools/pi-charset-mcp.mjs` + `src/mcp/server.ts`)
//    running on the exact same Pi-independent core (GBK/UTF-8 read/outline/ranges/edit/apply_patch/grep/check/fix/undo).
// 2. `preferSourceOverUtf8: true` defense against short GBK files accidentally forming valid UTF-8 byte sequences.
// 3. `pi-charset install-hook` (real Git pre-commit gate) and `pi-charset mcp-config` CLI helpers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { clearConfigCache } from "../src/config";
import { classifyBuffer, clearClassifyCache } from "../src/encoding/classify";
import { clearJournal } from "../src/journal";
import { clearDecodedReadCache, clearReadBaselines } from "../src/operations";
import { resolveReadPlan, resolveWritePlan } from "../src/resolve";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_BIN = path.join(REPO_ROOT, "tools", "pi-charset-mcp.mjs");
const CLI_BIN = path.join(REPO_ROOT, "tools", "pi-charset-cli.mjs");

class StdioMcpClient {
  private readonly proc;
  private readonly pending = new Map<number, (msg: any) => void>();
  private nextId = 1;
  private buf = "";
  public stderr = "";

  constructor(cwd: string, extraArgs: string[] = []) {
    this.proc = spawn(process.execPath, [MCP_BIN, "--cwd", cwd, ...extraArgs], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const resolve = this.pending.get(msg.id);
        if (resolve) {
          this.pending.delete(msg.id);
          resolve(msg);
        }
      }
    });
    this.proc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  request(method: string, params?: Record<string, unknown>, framed = false): Promise<any> {
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`MCP timeout waiting for ${method} (stderr: ${this.stderr})`)), 15_000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      if (framed) {
        this.proc.stdin.write(`Content-Length: ${Buffer.byteLength(payload, "utf8")}\r\n\r\n${payload}`);
      } else {
        this.proc.stdin.write(`${payload}\n`);
      }
    });
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      if (this.proc.exitCode !== null) return resolve();
      this.proc.once("exit", () => resolve());
      setTimeout(() => { this.proc.kill(); resolve(); }, 3000);
    });
  }
}

let dir: string;

beforeEach(() => {
  clearConfigCache();
  clearClassifyCache();
  clearDecodedReadCache();
  clearReadBaselines();
  clearJournal();
  dir = mkdtempSync(path.join(tmpdir(), "pi-charset-mcp-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("Same-core stdio MCP server (pi-charset-mcp)", () => {
  it("runs full read/outline/ranges/edit/Gate-1/SHA-1/apply_patch/grep/check/fix/undo lifecycle over real stdio JSON-RPC", async () => {
    writeFileSync(
      path.join(dir, ".pi-charset.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "error", verifyWrite: true }, null, 2),
    );
    const gbkSrc = [
      "// 电机控制主模块",
      "#define MOTOR_RPM 1200",
      "int init_motor(void) {",
      "  return MOTOR_RPM;",
      "}",
      "",
    ].join("\r\n");
    const motorPath = path.join(dir, "motor.c");
    writeFileSync(motorPath, iconv.encode(gbkSrc, "GBK"));

    const mixedPath = path.join(dir, "mixed.c");
    writeFileSync(mixedPath, iconv.encode("// 混合换行\r\nint a = 1;\nint b = 2;\r\n", "GBK"));

    const client = new StdioMcpClient(dir);
    try {
      const initRes = await client.request("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "codex-test", version: "1.0" },
      });
      expect(initRes.result.serverInfo.name).toBe("pi-charset-mcp");
      expect(initRes.result.protocolVersion).toBe("2025-03-26");
      expect(client.stderr.trim()).toBe("");

      const listRes = await client.request("tools/list");
      const names = listRes.result.tools.map((t: any) => t.name);
      expect(names).toEqual([
        "charset_read",
        "charset_write",
        "charset_edit",
        "charset_apply_patch",
        "charset_grep",
        "charset_check",
        "charset_fix",
      ]);
      // Every tool declares standard MCP annotations with openWorldHint: false (100% local, zero-network).
      for (const tool of listRes.result.tools) {
        expect(tool.annotations?.openWorldHint).toBe(false);
        const isReadOnly = ["charset_read", "charset_grep", "charset_check"].includes(tool.name);
        expect(tool.annotations?.readOnlyHint).toBe(isReadOnly);
        if (isReadOnly) expect(tool.annotations?.destructiveHint).toBe(false);
      }

      // 1. charset_read with outline & hashlines records SHA-1 baseline and surfaces GBK/CRLF badge
      const outlineRes = await client.request("tools/call", {
        name: "charset_read",
        arguments: { path: "motor.c", outline: true },
      });
      expect(outlineRes.result.isError).toBeUndefined();
      const outlineText = outlineRes.result.content[0].text as string;
      expect(outlineText).toContain("GBK · CRLF");
      expect(outlineText).toContain("init_motor");

      const hashRead = await client.request("tools/call", {
        name: "charset_read",
        arguments: { path: "motor.c", ranges: [[1, 3]], hashlines: true },
      });
      const hashText = hashRead.result.content[0].text as string;
      const line2Anchor = /2:([0-9a-f]{2})\|#define MOTOR_RPM 1200/.exec(hashText)?.[1];
      expect(line2Anchor).toBeTruthy();

      // 2. Gate 1 rejects unmappable emoji without mutating disk
      const badEdit = await client.request("tools/call", {
        name: "charset_edit",
        arguments: {
          path: "motor.c",
          hashlines: [{ op: "replace", start: `2:${line2Anchor}`, content: "#define MOTOR_RPM 1500 🚀" }],
        },
      });
      expect(badEdit.result.isError).toBe(true);
      expect(badEdit.result.content[0].text).toContain("UNENCODABLE");
      expect(iconv.decode(readFileSync(motorPath), "GBK")).toBe(gbkSrc);

      // 3. Valid Hashline edit updates GBK/CRLF file losslessly and returns new anchor
      const okEdit = await client.request("tools/call", {
        name: "charset_edit",
        arguments: {
          path: "motor.c",
          hashlines: [{ op: "replace", start: `2:${line2Anchor}`, content: "#define MOTOR_RPM 1500 // 提速" }],
        },
      });
      expect(okEdit.result.isError).toBeUndefined();
      expect(okEdit.result.content[0].text).toContain("Updated anchors");
      const rawAfterEdit = readFileSync(motorPath);
      expect(iconv.decode(rawAfterEdit, "GBK")).toContain("#define MOTOR_RPM 1500 // 提速\r\n");

      // 4. SHA-1 read baseline catches external modification before charset_write
      writeFileSync(motorPath, iconv.encode(gbkSrc.replace("1200", "9999"), "GBK"));
      const staleWrite = await client.request("tools/call", {
        name: "charset_write",
        arguments: { path: "motor.c", content: "// 覆盖尝试\r\n" },
      });
      expect(staleWrite.result.isError).toBe(true);
      expect(staleWrite.result.content[0].text).toContain("STALE_READ");

      // Restore expected content & re-read to refresh baseline for undo/patch tests
      writeFileSync(motorPath, rawAfterEdit);
      await client.request("tools/call", { name: "charset_read", arguments: { path: "motor.c" } });

      // 5. charset_apply_patch atomically updates GBK and adds a new file
      const patchRes = await client.request("tools/call", {
        name: "charset_apply_patch",
        arguments: {
          patch: [
            "*** Begin Patch",
            "*** Update File: motor.c",
            "@@",
            "-  return MOTOR_RPM;",
            "+  return MOTOR_RPM + 1;",
            "*** Add File: note.c",
            "+// 新增模块注释",
            "*** End Patch",
          ].join("\n"),
        },
      });
      expect(patchRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(motorPath), "GBK")).toContain("return MOTOR_RPM + 1;\r\n");
      expect(iconv.decode(readFileSync(path.join(dir, "note.c")), "GBK")).toContain("新增模块注释");

      // 6. charset_grep finds Chinese text inside GBK files
      const grepRes = await client.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "新增模块注释", literal: true, filesOnly: true },
      });
      expect(grepRes.result.isError).toBeUndefined();
      expect(grepRes.result.content[0].text).toContain("note.c (1)");

      // 7. charset_check explains single file and scans workspace health
      const checkFile = await client.request("tools/call", {
        name: "charset_check",
        arguments: { path: "mixed.c" },
      });
      expect(checkFile.result.content[0].text).toContain("MIXED");
      const checkAll = await client.request("tools/call", {
        name: "charset_check",
        arguments: {},
      });
      expect(checkAll.result.content[0].text).toContain("mixed.c");

      // 8. charset_fix normalizes mixed EOLs and supports session undo
      const fixRes = await client.request("tools/call", {
        name: "charset_fix",
        arguments: { action: "normalize_eol", path: "mixed.c", to: "CRLF" },
      });
      expect(fixRes.result.isError).toBeUndefined();
      expect(readFileSync(mixedPath).includes(Buffer.from("\r\n"))).toBe(true);
      expect(iconv.decode(readFileSync(mixedPath), "GBK")).toBe("// 混合换行\r\nint a = 1;\r\nint b = 2;\r\n");

      const undoRes = await client.request("tools/call", {
        name: "charset_fix",
        arguments: { action: "undo" },
      });
      expect(undoRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(mixedPath), "GBK")).toBe("// 混合换行\r\nint a = 1;\nint b = 2;\r\n");
    } finally {
      await client.close();
    }
  });

  it("runs 100% zero-config with NO .pi-charset.json, coerces LLM args, inherits sibling GBK/CRLF, and answers MCP probes", async () => {
    const drvPath = path.join(dir, "driver.c");
    writeFileSync(drvPath, iconv.encode("// 驱动初始化\r\nint drv_init(void) { return 0; }\r\n", "GBK"));

    const client = new StdioMcpClient(dir);
    try {
      const initRes = await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(initRes.result.instructions).toContain("no .pi-charset.json needed");
      expect((await client.request("ping")).result).toEqual({});
      expect((await client.request("resources/list")).result).toEqual({ resources: [] });
      expect((await client.request("prompts/list")).result).toEqual({ prompts: [] });

      // file_path alias + JSON-stringified ranges work with ZERO .pi-charset.json
      const readRes = await client.request("tools/call", {
        name: "charset_read",
        arguments: { file_path: "driver.c", ranges: "[[1,2]]" },
      });
      expect(readRes.result.isError).toBeUndefined();
      expect(readRes.result.content[0].text).toContain("驱动初始化");

      // Single-object edits coercion works on GBK/CRLF without .pi-charset.json
      const editRes = await client.request("tools/call", {
        name: "charset_edit",
        arguments: { file_path: "driver.c", edits: { oldText: "return 0;", newText: "return 1; // 完成" } },
      });
      expect(editRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(drvPath), "GBK")).toContain("return 1; // 完成 }\r\n");

      // New file automatically inherits GBK + CRLF from sibling driver.c with NO .pi-charset.json
      const writeRes = await client.request("tools/call", {
        name: "charset_write",
        arguments: { file_path: "helper.c", content: "// 辅助函数\nint helper(void) { return 2; }\n" },
      });
      expect(writeRes.result.isError).toBeUndefined();
      const helperRaw = readFileSync(path.join(dir, "helper.c"));
      expect(iconv.decode(helperRaw, "GBK")).toBe("// 辅助函数\r\nint helper(void) { return 2; }\r\n");

      // Zero-config grep finds Chinese in GBK files
      const grepRes = await client.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "辅助函数", literal: true },
      });
      expect(grepRes.result.content[0].text).toContain("helper.c:1:");
    } finally {
      await client.close();
    }
  });

  it("supports CLI flags (--encoding GBK --eol CRLF --prefer-legacy --hashlines) with ZERO .pi-charset.json files", async () => {
    const collidingPath = path.join(dir, "short.h");
    writeFileSync(collidingPath, iconv.encode("/* 涓浗 */\r\n", "GBK"));

    const client = new StdioMcpClient(dir, ["--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--hashlines"]);
    try {
      await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // Colliding tiny GBK header is read as GBK (not hijacked as UTF-8) and auto-annotated with hashlines
      const readRes = await client.request("tools/call", {
        name: "charset_read",
        arguments: { path: "short.h" },
      });
      expect(readRes.result.isError).toBeUndefined();
      const txt = readRes.result.content[0].text as string;
      expect(txt).toContain("[GBK · CRLF]");
      expect(txt).toMatch(/1:[0-9a-f]{2}\|\/\* 涓浗 \*\//);

      // Brand-new file in an otherwise empty directory writes as GBK + CRLF without any .pi-charset.json
      const newRes = await client.request("tools/call", {
        name: "charset_write",
        arguments: { path: "fresh.c", content: "// 串口驱动\nint uart(void) { return 0; }\n" },
      });
      expect(newRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(path.join(dir, "fresh.c")), "GBK")).toBe("// 串口驱动\r\nint uart(void) { return 0; }\r\n");

      // CLI check gate also enforces GBK + CRLF + prefer-legacy with ZERO .pi-charset.json
      const cliOut = execFileSync(
        process.execPath,
        [CLI_BIN, "check", dir, "--encoding", "GBK", "--eol", "CRLF", "--prefer-legacy", "--strict-eol", "--json"],
        { encoding: "utf8" },
      );
      const parsed = JSON.parse(cliOut);
      expect(parsed.ok).toBe(true);
      expect(parsed.violations).toEqual([]);
    } finally {
      await client.close();
    }
  });
});

describe("preferSourceOverUtf8 short-file GBK-in-UTF-8 collision defense", () => {
  it("prevents short GBK bytes that accidentally form valid UTF-8 from being hijacked when preferSourceOverUtf8=true", async () => {
    // Bytes E4 B8 AD E5 9B BD are simultaneously valid UTF-8 ("中国") and lossless GBK ("涓浗").
    const collidingBytes = iconv.encode("/* 涓浗 */\r\n", "GBK");
    const utf8WithBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("// 中国\n", "utf8")]);
    const nonGbkUtf8 = Buffer.from("// 你好吗 pure utf8\n", "utf8"); // 9 UTF-8 bytes cannot form valid 2-byte GBK pairs

    // Default behavior (preferSourceOverUtf8=false): UTF-8 wins on colliding bytes.
    expect(classifyBuffer(collidingBytes, { sourceEncoding: "GBK" }).kind).toBe("utf8");

    // With preferSourceOverUtf8=true: colliding BOM-less bytes classify as GBK, while BOM and non-GBK UTF-8 stay UTF-8!
    const vGbk = classifyBuffer(collidingBytes, { sourceEncoding: "GBK", preferSourceOverUtf8: true });
    expect(vGbk.kind).toBe("cjk");
    expect(vGbk.encoding).toBe("GBK");
    expect(classifyBuffer(utf8WithBom, { sourceEncoding: "GBK", preferSourceOverUtf8: true }).kind).toBe("utf8-bom");
    expect(classifyBuffer(nonGbkUtf8, { sourceEncoding: "GBK", preferSourceOverUtf8: true }).kind).toBe("utf8");

    // End-to-end config + resolveReadPlan + resolveWritePlan + CLI check gate parity
    writeFileSync(
      path.join(dir, ".pi-charset.json"),
      JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", protectUtf8: true, preferSourceOverUtf8: true }),
    );
    const shortHeader = path.join(dir, "short.h");
    writeFileSync(shortHeader, collidingBytes);

    const readPlan = await resolveReadPlan(shortHeader, collidingBytes, true);
    expect(readPlan.encoding).toBe("GBK");
    const writePlan = await resolveWritePlan(shortHeader, "/* 涓浗更新 */\r\n", collidingBytes);
    expect(writePlan.encoding).toBe("GBK");
    expect(writePlan.reject).toBeNull();

    const cliOut = execFileSync(process.execPath, [CLI_BIN, "check", dir, "--json"], { encoding: "utf8" });
    const parsed = JSON.parse(cliOut);
    expect(parsed.ok).toBe(true);
    expect(parsed.violations).toEqual([]);
  });
});

describe("CLI install-hook and mcp-config helpers", () => {
  it("installs a managed pre-commit hook safely without clobbering custom hooks and outputs client MCP configs", () => {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    const out = execFileSync(process.execPath, [CLI_BIN, "install-hook", "--strict-eol"], { cwd: dir, encoding: "utf8" });
    expect(out).toContain("Installed pre-commit encoding gate");

    const hookPath = path.join(dir, ".git", "hooks", "pre-commit");
    expect(existsSync(hookPath)).toBe(true);
    const script = readFileSync(hookPath, "utf8");
    expect(script).toContain("# pi-charset-managed-hook");
    expect(script).toContain("--staged --strict-eol");

    // Re-running on a managed hook succeeds idempotently.
    execFileSync(process.execPath, [CLI_BIN, "install-hook"], { cwd: dir, encoding: "utf8" });

    // Custom hook without marker is protected unless --force is specified.
    writeFileSync(hookPath, "#!/bin/sh\necho custom\n");
    let refused = false;
    try {
      execFileSync(process.execPath, [CLI_BIN, "install-hook"], { cwd: dir, stdio: "pipe" });
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);

    const codexCfg = execFileSync(process.execPath, [CLI_BIN, "mcp-config", "--client", "codex"], { encoding: "utf8" });
    expect(codexCfg).toContain("[mcp_servers.pi-charset]");
    expect(codexCfg).toContain("pi-charset-mcp");

    const agCfg = execFileSync(process.execPath, [CLI_BIN, "mcp-config", "--client", "antigravity"], { encoding: "utf8" });
    expect(agCfg).toContain('"mcpServers"');
    expect(agCfg).toContain("pi-charset-mcp");
  });
});
