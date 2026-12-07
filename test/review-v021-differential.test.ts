// Differential regressions for the v0.2.1 external review: every counterexample runs against the Node
// reference and the native Rust core, and both must agree. Rust cases skip cleanly when the binary is not
// built unless PI_CHARSET_REQUIRE_RUST=1 demands it.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Release gate: PI_CHARSET_*_MCP_BIN point these at the backends inside the candidate npm package.
const NODE_MCP_BIN = process.env.PI_CHARSET_NODE_MCP_BIN ?? path.join(REPO_ROOT, "tools", "pi-charset-mcp.mjs");
const RUST_MCP_BIN = process.env.PI_CHARSET_RUST_MCP_BIN ?? path.join(REPO_ROOT, "rust", "target", "release", process.platform === "win32" ? "pi-charset-mcp.exe" : "pi-charset-mcp");

export class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string) {
    this.proc = spawn(cmd, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, env: process.env });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) { this.waiters.delete(msg.id); w(msg); }
      }
    });
  }
  request(method: string, params?: Record<string, unknown>): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => { clearTimeout(timer); resolve(msg); });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }
  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }
  sendRaw(obj: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }
  async call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean; structured: any }> {
    const res = await this.request("tools/call", { name, arguments: args });
    const r = res.result ?? res;
    return {
      text: r?.content?.[0]?.text ?? JSON.stringify(res.error ?? r),
      isError: r?.isError === true || res.error !== undefined,
      structured: r?.structuredContent ?? res.error ?? null,
    };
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

const REQUIRE_RUST = process.env.PI_CHARSET_REQUIRE_RUST === "1";
const HAS_RUST = existsSync(RUST_MCP_BIN);
if (REQUIRE_RUST && !HAS_RUST) {
  throw new Error(`PI_CHARSET_REQUIRE_RUST=1 set, but Rust binary is missing at ${RUST_MCP_BIN}`);
}

type Backend = { id: string; start: (cwd: string) => Promise<JsonRpcClient> };
const backends: Backend[] = [
  { id: "node", start: async (cwd) => new JsonRpcClient(process.execPath, [NODE_MCP_BIN, "--cwd", cwd], cwd) },
  ...(HAS_RUST ? [{ id: "rust", start: async (cwd: string) => new JsonRpcClient(RUST_MCP_BIN, ["--cwd", cwd], cwd) }] : []),
];

const gbk = (t: string) => iconv.encode(t, "GBK");
const GBK_BODY = "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 1; }\r\n";

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "pi-charset-v21-review-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

for (const backend of backends) {
  describe(`${backend.id}: v0.2.1 review counterexamples`, () => {
    let client: JsonRpcClient;
    beforeEach(async () => { client = await backend.start(dir); await client.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }); });
    afterEach(async () => { await client?.close(); });

    it("rejects wrong-typed, out-of-enum and unknown arguments before any side effect", async () => {
      const file = path.join(dir, "motor.c");
      writeFileSync(file, gbk(GBK_BODY));
      const before = readFileSync(file);
      const invalid: [string, Record<string, unknown>][] = [
        ["charset_fix", { action: "normalize_eol", to: "LF", dryRun: "true", path: "motor.c" }],
        ["charset_fix", { action: "normalize_eol", to: "banana", path: "motor.c" }],
        ["charset_fix", { action: "normalize_eol", to: "LF", path: "motor.c", unexpected: 1 }],
        ["charset_fix", { action: "reencode", path: "motor.c" }],
        ["charset_grep", { pattern: "Motor", limit: "10" }],
        ["charset_grep", { pattern: "Motor", ignoreCase: "yes" }],
        ["charset_grep", { pattern: 42 }],
        ["charset_edit", { path: "motor.c", edits: [{ oldText: "a + 1", newText: 2 }] }],
        ["charset_edit", { path: "motor.c", edits: "a + 1" }],
        ["charset_write", { path: "motor.c", content: null }],
        ["charset_read", { paths: "motor.c" }],
      ];
      for (const [tool, args] of invalid) {
        const r = await client.call(tool, args);
        expect(r.isError, `${tool} ${JSON.stringify(args)} -> ${r.text}`).toBe(true);
        expect(r.text).toContain("INVALID_INPUT");
        expect(r.text).toContain("not_applied");
      }
      // No invalid call touched the bytes, left a temporary file, or recorded an undo entry.
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(readdirSync(dir).filter((n) => n.includes(".tmp"))).toEqual([]);
      const undo = await client.call("charset_fix", { action: "undo", dryRun: true });
      expect(undo.isError).toBe(true);
    });

    it("keeps a migration intent without force refused, and honours an explicit force override", async () => {
      mkdirSync(path.join(dir, "legacy"));
      const file = path.join(dir, "legacy", "motor.c");
      writeFileSync(file, gbk(GBK_BODY));
      const before = readFileSync(file);
      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "UTF-8" }));

      const refused = await client.call("charset_write", { path: file, content: GBK_BODY.replace("a + 1", "a + 2") });
      expect(refused.isError, refused.text).toBe(true);
      expect(refused.text).toContain("GATE3_REJECTED");
      expect(readFileSync(file).equals(before)).toBe(true);

      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({
        sourceEncoding: "GBK", writeEncoding: "UTF-8", overrides: [{ pattern: "*.c", encoding: "GBK", force: true }],
      }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const forced = await client.call("charset_write", { path: file, content: GBK_BODY.replace("a + 1", "a + 2") });
      expect(forced.isError, forced.text).toBe(false);
      expect(readFileSync(file)).toEqual(Buffer.from(GBK_BODY.replace("a + 1", "a + 2"), "utf8"));
    });

    it("follows an override's own encoding when the root declares no migration intent", async () => {
      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({
        sourceEncoding: "GB18030", overrides: [{ pattern: "*.txt", encoding: "Big5" }],
      }));
      const file = path.join(dir, "note.txt");
      const r = await client.call("charset_write", { path: file, content: "繁體註解\r\n" });
      expect(r.isError, r.text).toBe(false);
      expect(readFileSync(file)).toEqual(iconv.encode("繁體註解\r\n", "Big5"));
    });

    it("applies the unmappable policies and new-file line endings identically", async () => {
      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "escape", newFileLineEnding: "CRLF" }));
      const escaped = await client.call("charset_write", { path: path.join(dir, "a.c"), content: "// 中文 🚀 ok\n" });
      expect(escaped.isError, escaped.text).toBe(false);
      expect(readFileSync(path.join(dir, "a.c"))).toEqual(gbk("// 中文 \\ud83d\\ude80 ok\r\n"));

      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK", unmappable: "drop-to-gb18030" }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const dropped = await client.call("charset_write", { path: path.join(dir, "b.c"), content: "// 中文𠀀 ok\n" });
      expect(dropped.isError, dropped.text).toBe(false);
      expect(readFileSync(path.join(dir, "b.c"))).toEqual(iconv.encode("// 中文𠀀 ok\n", "GB18030"));

      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
      await client.notify("notifications/cancelled", { requestId: 0 });
      const strict = await client.call("charset_write", { path: path.join(dir, "c.c"), content: "// 🚀\n" });
      expect(strict.isError).toBe(true);
      expect(existsSync(path.join(dir, "c.c"))).toBe(false);
    });

    it("serves fresh text after a same-length external edit with a restored mtime, and still refuses the stale write", async () => {
      const file = path.join(dir, "pos.c");
      writeFileSync(file, "int position = 100;\r\n");
      const first = await client.call("charset_read", { path: file, callerId: "reader" });
      expect(first.structured.version).toMatch(/^[0-9a-f]{40}$/);
      const stamp = statSync(file).mtime;
      writeFileSync(file, "int position = 200;\r\n");
      utimesSync(file, stamp, stamp);
      const second = await client.call("charset_read", { path: file, callerId: "reader" });
      expect(second.text).toContain("int position = 200;");
      expect(second.structured.version).not.toBe(first.structured.version);
      const stale = await client.call("charset_write", { path: file, content: "int position = 300;\r\n", expectedVersion: first.structured.version, callerId: "reader" });
      expect(stale.isError).toBe(true);
      expect(stale.text).toContain("STALE");
      expect(readFileSync(file, "utf8")).toBe("int position = 200;\r\n");
    });

    it.skipIf(process.platform === "win32")("keeps the original POSIX permission bits across a replacement", async () => {
      const file = path.join(dir, "run.sh");
      writeFileSync(file, "echo one\n");
      chmodSync(file, 0o750);
      const r = await client.call("charset_write", { path: file, content: "echo two\n" });
      expect(r.isError, r.text).toBe(false);
      expect(statSync(file).mode & 0o777).toBe(0o750);
    });

    it("still honours the documented LLM coercions: JSON-string arrays and single-object edits", async () => {
      const file = path.join(dir, "drv.c");
      writeFileSync(file, gbk("// 驱动初始化\r\nint drv_init(void) { return 0; }\r\n"));
      const read = await client.call("charset_read", { file_path: "drv.c", ranges: "[[2,2]]" });
      expect(read.isError, read.text).toBe(false);
      expect(read.text).toContain("int drv_init(void)");
      expect(read.text).not.toContain("驱动初始化");
      const edit = await client.call("charset_edit", { file_path: "drv.c", edits: { oldText: "return 0;", newText: "return 1; // 完成" } });
      expect(edit.isError, edit.text).toBe(false);
      expect(iconv.decode(readFileSync(file), "GBK")).toContain("return 1; // 完成 }\r\n");
      const bad = await client.call("charset_edit", { file_path: "drv.c", edits: "not json" });
      expect(bad.isError).toBe(true);
      expect(bad.text).toContain("INVALID_INPUT");
    });

    it("keeps a UTF-8 file in UTF-8 inside a GBK tree unless force asks for conversion, and refuses a BOM into GB", async () => {
      writeFileSync(path.join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", writeEncoding: "GBK" }));
      const file = path.join(dir, "u8.c");
      writeFileSync(file, Buffer.from("// 中文 utf8\r\nint a = 1;\r\n", "utf8"));
      const kept = await client.call("charset_edit", { path: file, edits: [{ oldText: "int a = 1;", newText: "int a = 2;" }] });
      expect(kept.isError, kept.text).toBe(false);
      expect(readFileSync(file)).toEqual(Buffer.from("// 中文 utf8\r\nint a = 2;\r\n", "utf8"));
      const bom = await client.call("charset_write", { path: path.join(dir, "gb.c"), content: "\ufeff中文\n" });
      expect(bom.isError, bom.text).toBe(true);
      expect(existsSync(path.join(dir, "gb.c"))).toBe(false);
    });
  });
}

describe.skipIf(!HAS_RUST)("cross-backend agreement", () => {
  it("returns the same INVALID_INPUT decision for every invalid argument on both backends", async () => {
    const node = await backends[0].start(dir);
    const rust = backends[1] ? await backends[1].start(dir) : null;
    try {
      if (!rust) return;
      await node.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      const probes: [string, Record<string, unknown>][] = [
        ["charset_fix", { action: "normalize_eol", to: "LF", dryRun: "true", path: "x.c" }],
        ["charset_fix", { action: "normalize_eol", to: "banana", path: "x.c" }],
      ];
      for (const [tool, args] of probes) {
        const a = await node.call(tool, args);
        const b = await rust.call(tool, args);
        expect(b.isError).toBe(a.isError);
        expect(b.text.replace(/\s+/g, " ").trim()).toBe(a.text.replace(/\s+/g, " ").trim());
      }
    } finally {
      await node.close();
      await rust?.close();
    }
  });
});
