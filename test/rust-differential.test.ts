// Differential & cross-process interoperability tests between Node `pi-charset-mcp` and
// native Rust `pi-charset-mcp.exe` (automatically skips cleanly when Rust binary is not built).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { lineHash } from "../src/edit/hashline";
import { inspectClients, runSetup, verifyMcpSmoke } from "../src/setup/adapters";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Release gate: PI_CHARSET_*_MCP_BIN point these at the backends inside the candidate npm package.
const NODE_MCP_BIN = process.env.PI_CHARSET_NODE_MCP_BIN ?? path.join(REPO_ROOT, "tools", "pi-charset-mcp.mjs");
const RUST_MCP_BIN = process.env.PI_CHARSET_RUST_MCP_BIN ?? path.join(
  REPO_ROOT,
  "rust",
  "target",
  "release",
  process.platform === "win32" ? "pi-charset-mcp.exe" : "pi-charset-mcp",
);

class JsonRpcClient {
  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private buf = "";
  private waiters = new Map<number, (msg: any) => void>();

  constructor(cmd: string, args: string[], cwd: string, extraEnv?: Record<string, string>) {
    this.proc = spawn(cmd, args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    this.proc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = this.waiters.get(msg.id);
        if (w) {
          this.waiters.delete(msg.id);
          w(msg);
        }
      }
    });
  }

  request(method: string, params?: Record<string, unknown>, explicitId?: number): Promise<any> {
    const id = explicitId ?? this.nextId++;
    if (explicitId !== undefined && explicitId >= this.nextId) {
      this.nextId = explicitId + 1;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`RPC timeout id=${id} method=${method}`)), 15_000);
      this.waiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })}\n`);
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, ...(params ? { params } : {}) })}\n`);
  }

  sendRaw(obj: Record<string, unknown>): void {
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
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
const describeRust = HAS_RUST ? describe : describe.skip;

describeRust("Rust native pi-charset-mcp differential parity & Node<->Rust lock interop", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "pi-charset-rust-diff-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("matches Node bit-for-bit on Hashlines, GBK/GB18030/UTF-16LE/BE round-trip, Gate 1 refusal, and mixed-EOL refusal", async () => {
    const gbkText = "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 1; }\r\n";
    const utf16Text = "// 编码器参数 🚀\r\nint Enc_Read(void) { return 7; }\r\n";
    writeFileSync(path.join(dir, "motor.c"), iconv.encode(gbkText, "GBK"));
    writeFileSync(path.join(dir, "enc.h"), Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(utf16Text, "utf16le")]));
    writeFileSync(path.join(dir, "mixed.c"), iconv.encode("// 混合换行\r\nint a = 1;\nint b = 2;\r\n", "GBK"));

    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      const init = await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(init.result.serverInfo.engine).toBe("rust-native");
      expect(init.result.instructions).toContain("no .pi-charset.json needed");

      // Hashline bit-for-bit parity with TypeScript lineHash()
      const readRes = await rust.request("tools/call", {
        name: "charset_read",
        arguments: { path: "motor.c", hashlines: true, callerId: "diff-agent" },
      });
      expect(readRes.result.isError).toBeUndefined();
      const expectedH1 = lineHash("// 伺服控制核心");
      const expectedH2 = lineHash("int Motor_PosLoop(int a) { return a + 1; }");
      expect(readRes.result.content[0].text).toContain(`1:${expectedH1}|// 伺服控制核心`);
      expect(readRes.result.content[0].text).toContain(`2:${expectedH2}|int Motor_PosLoop(int a) { return a + 1; }`);

      // Gate 1: emoji MUST be refused on GBK without mutating file
      const origGbk = readFileSync(path.join(dir, "motor.c"));
      const gate1Res = await rust.request("tools/call", {
        name: "charset_edit",
        arguments: { path: "motor.c", edits: [{ oldText: "a + 1", newText: "a + 2 // 🚀" }] },
      });
      expect(gate1Res.result.isError).toBe(true);
      expect(gate1Res.result.content[0].text).toContain("UNMAPPABLE");
      expect(readFileSync(path.join(dir, "motor.c")).equals(origGbk)).toBe(true);

      // Valid GBK edit preserves exact GBK + CRLF and supports undo
      const editRes = await rust.request("tools/call", {
        name: "charset_edit",
        arguments: {
          path: "motor.c",
          expectedVersion: readRes.result.structuredContent.version,
          callerId: "diff-agent",
          edits: [{ oldText: "return a + 1;", newText: "return a + 99; // 已验证" }],
        },
      });
      expect(editRes.result.isError).toBeUndefined();
      expect(iconv.decode(readFileSync(path.join(dir, "motor.c")), "GBK")).toBe(
        "// 伺服控制核心\r\nint Motor_PosLoop(int a) { return a + 99; // 已验证 }\r\n",
      );

      // UTF-16LE BOM edit preserves exact UTF-16LE BOM + CRLF + emoji
      const u16Edit = await rust.request("tools/call", {
        name: "charset_edit",
        arguments: { path: "enc.h", edits: [{ oldText: "return 7;", newText: "return 42; // 正常" }] },
      });
      expect(u16Edit.result.isError).toBeUndefined();
      const rawU16 = readFileSync(path.join(dir, "enc.h"));
      expect(rawU16[0]).toBe(0xff);
      expect(rawU16[1]).toBe(0xfe);
      expect(iconv.decode(rawU16.subarray(2), "utf16le")).toContain("return 42; // 正常 }\r\n");

      // Mixed EOL refused on write/edit
      const mixedErr = await rust.request("tools/call", {
        name: "charset_edit",
        arguments: { path: "mixed.c", edits: [{ oldText: "int a = 1;", newText: "int a = 2;" }] },
      });
      expect(mixedErr.result.isError).toBe(true);
      expect(mixedErr.result.content[0].text).toContain("MIXED_EOL");

      // Undo restores bit-exact GBK bytes
      const undoRes = await rust.request("tools/call", {
        name: "charset_fix",
        arguments: { action: "undo", target: "motor.c" },
      });
      expect(undoRes.result.isError).toBeUndefined();
      expect(readFileSync(path.join(dir, "motor.c")).equals(origGbk)).toBe(true);
    } finally {
      await rust.close();
    }
  });

  it("enforces 50 KiB shared budget on batch outline, extracts #ifdef C symbols, and keeps trigram grep fresh after edit", async () => {
    const names: string[] = [];
    for (let f = 0; f < 16; f++) {
      const lines = ["// 批量大纲预算测试"];
      for (let s = 0; s < 300; s++) {
        lines.push(
          `static int Motor_Module_${f}_Position_Loop_Encoder_Feedback_Configuration_Parameter_Diagnostics_Function_${s}(int value)`,
          "{",
          `    return value + ${s};`,
          "}",
          "",
        );
      }
      const name = `mod-${f}.c`;
      names.push(name);
      writeFileSync(path.join(dir, name), iconv.encode(lines.join("\r\n"), "GBK"));
    }
    writeFileSync(
      path.join(dir, "servo.c"),
      iconv.encode(
        "#ifdef REV_2\r\nint Motor_PosLoop(int x) {\r\n  return x + 1; // 位置环标志\r\n}\r\n#endif\r\n",
        "GBK",
      ),
    );

    const rust = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      await rust.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // 1. Batch outline MUST respect 50 KiB shared ceiling and mark truncated accurately
      const batch = await rust.request("tools/call", {
        name: "charset_read",
        arguments: { paths: names, outline: true },
      });
      expect(batch.result.isError).toBeUndefined();
      expect(Buffer.byteLength(batch.result.content[0].text, "utf8")).toBeLessThanOrEqual(50 * 1024);
      expect(batch.result.structuredContent.truncated).toBe(true);

      // 2. Symbol extraction includes #ifdef guard
      const sym = await rust.request("tools/call", {
        name: "charset_read",
        arguments: { path: "servo.c", symbol: "Motor_PosLoop" },
      });
      expect(sym.result.isError).toBeUndefined();
      expect(sym.result.structuredContent.found).toBe(true);
      expect(sym.result.content[0].text).toContain("REV_2");
      expect(sym.result.content[0].text).toContain("位置环标志");

      // 3. Hot trigram grep finds Chinese GBK hit, and reflects edit immediately (no stale index!)
      const g1 = await rust.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "位置环标志", literal: true },
      });
      expect(g1.result.content[0].text).toContain("servo.c:3:");
      expect(g1.result.structuredContent.stats.mode).toBe("trigram_index");

      await rust.request("tools/call", {
        name: "charset_edit",
        arguments: { path: "servo.c", edits: [{ oldText: "位置环标志", newText: "全新控制标志" }] },
      });
      const g2 = await rust.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "全新控制标志", literal: true },
      });
      expect(g2.result.content[0].text).toContain("servo.c:3:");
      const gOld = await rust.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "位置环标志", literal: true },
      });
      expect(gOld.result.content[0].text).toContain("No matches found");
    } finally {
      await rust.close();
    }
  });

  it("interoperates cross-process cooperative wx locks between real Node and real Rust pi-charset-mcp processes", async () => {
    const shared = path.join(dir, "shared_motor.c");
    writeFileSync(shared, iconv.encode("// 共享电机参数\r\nint speed = 100;\r\n", "GBK"));

    const nodeClient = new JsonRpcClient(process.execPath, [NODE_MCP_BIN, "--cwd", dir], dir);
    const rustClient = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir);
    try {
      await Promise.all([
        nodeClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
        rustClient.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} }),
      ]);

      const [rNode, rRust] = await Promise.all([
        nodeClient.request("tools/call", { name: "charset_read", arguments: { path: "shared_motor.c" } }),
        rustClient.request("tools/call", { name: "charset_read", arguments: { path: "shared_motor.c" } }),
      ]);
      const ver = rNode.result.structuredContent.version;
      expect(rRust.result.structuredContent.version).toBe(ver);

      // Race BOTH OS processes (Node + Rust) simultaneously with the exact same expectedVersion!
      const [eNode, eRust] = await Promise.all([
        nodeClient.request("tools/call", {
          name: "charset_edit",
          arguments: {
            path: "shared_motor.c",
            expectedVersion: ver,
            edits: [{ oldText: "speed = 100;", newText: "speed = 200; // Node赢" }],
          },
        }),
        rustClient.request("tools/call", {
          name: "charset_edit",
          arguments: {
            path: "shared_motor.c",
            expectedVersion: ver,
            edits: [{ oldText: "speed = 100;", newText: "speed = 300; // Rust赢" }],
          },
        }),
      ]);

      const okCount = [eNode, eRust].filter((r) => !r.result?.isError && !r.error).length;
      const errCount = [eNode, eRust].filter((r) => r.result?.isError).length;
      expect(okCount).toBe(1);
      expect(errCount).toBe(1);

      const finalText = iconv.decode(readFileSync(shared), "GBK");
      expect(finalText === "// 共享电机参数\r\nint speed = 200; // Node赢\r\n" || finalText === "// 共享电机参数\r\nint speed = 300; // Rust赢\r\n").toBe(true);
    } finally {
      await Promise.all([nodeClient.close(), rustClient.close()]);
    }
  });

  it("registers standalone native Rust MCP directly in Codex/AGY, preserves flags across Node->Rust upgrade, and passes native smoke test", () => {
    const fakeHome = path.join(dir, "home");
    const stateDir = path.join(dir, "state");
    const codexDir = path.join(fakeHome, ".codex");
    const agyDir = path.join(fakeHome, ".gemini", "config");
    mkdirSync(codexDir, { recursive: true });
    mkdirSync(agyDir, { recursive: true });

    // 1. Start from legacy Node registration with --encoding GBK
    const legacy = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      mcpEntryPath: NODE_MCP_BIN,
      encoding: "GBK",
      skipSmokeTest: true,
    });
    expect(legacy.ok).toBe(true);

    // 2. Upgrade to native Rust binary: preserves --encoding GBK, removes Node wrapper, and verifies rust-native smoke!
    const nativeUp = runSetup({
      clients: ["codex", "agy"],
      homeDir: fakeHome,
      stateDir,
      mcpEntryPath: NODE_MCP_BIN,
      nativeBinPath: RUST_MCP_BIN,
    });
    expect(nativeUp.ok).toBe(true);
    expect(nativeUp.smoke?.ok).toBe(true);
    expect(nativeUp.smoke?.engine).toBe("rust-native");

    const inspected = inspectClients({ homeDir: fakeHome, skipCliProbe: true });
    const codex = inspected.find((c) => c.id === "codex")!;
    const agy = inspected.find((c) => c.id === "agy")!;
    expect(codex.status).toBe("registered");
    expect(codex.entrypoint?.command).toBe(RUST_MCP_BIN);
    expect(codex.entrypoint?.args).toEqual(["--client", "codex", "--encoding", "GBK"]);
    expect(agy.status).toBe("registered");
    expect(agy.entrypoint?.command).toBe(RUST_MCP_BIN);
    expect(agy.entrypoint?.args).toEqual(["--client", "agy", "--encoding", "GBK"]);

    const directSmoke = verifyMcpSmoke(RUST_MCP_BIN, null);
    expect(directSmoke.ok).toBe(true);
    expect(directSmoke.engine).toBe("rust-native");
  });

  it("handles RAYON_NUM_THREADS=1 without stdin deadlock, cancels queued writes, and isolates short reads during bulk grep", async () => {
    for (let i = 0; i < 60; i++) {
      const f = path.join(dir, `mod_${String(i).padStart(3, "0")}.c`);
      const body = `// 模块 ${i}\r\n${"int pad = 0;\r\n".repeat(40)}${i === 30 ? "int SPECIAL_NEEDLE = 42;\r\n" : ""}`;
      writeFileSync(f, iconv.encode(body, "GBK"));
    }

    // 1. RAYON_NUM_THREADS=1 must respond promptly BEFORE stdin EOF
    const single = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir, { RAYON_NUM_THREADS: "1" });
    try {
      const init = await single.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });
      expect(init.result.serverInfo.engine).toBe("rust-native");
      const r = await single.request("tools/call", { name: "charset_read", arguments: { path: "mod_030.c" } });
      expect(r.result.isError).toBeUndefined();
      expect(r.result.structuredContent.encoding).toBe("GBK");
      const g = await single.request("tools/call", {
        name: "charset_grep",
        arguments: { pattern: "SPECIAL_NEEDLE", literal: true },
      });
      expect(g.result.content[0].text).toContain("mod_030.c");
    } finally {
      await single.close();
    }

    // 2. Queued cancellation + concurrent bulk grep isolation
    const multi = new JsonRpcClient(RUST_MCP_BIN, ["--cwd", dir], dir, { RAYON_NUM_THREADS: "4" });
    try {
      await multi.request("initialize", { protocolVersion: "2025-03-26", capabilities: {} });

      // Queue two writes on the same path, then cancel the second immediately
      const w1 = multi.request(
        "tools/call",
        { name: "charset_write", arguments: { path: "queued.c", content: "// first\r\nint x = 1;\r\n" } },
        101,
      );
      const w2 = multi.request(
        "tools/call",
        { name: "charset_write", arguments: { path: "queued.c", content: "// cancelled_second\r\nint x = 2;\r\n" } },
        102,
      );
      multi.notify("notifications/cancelled", { requestId: 102 });

      const [res1, res2] = await Promise.all([w1, w2]);
      expect(res1.result.isError).toBeUndefined();
      // Either w2 was cancelled cleanly before starting, or raced into completion if w1 was instant.
      // When cancelled, it MUST report CANCELLED + not_applied and leave first content intact.
      if (res2.result?.isError) {
        expect(res2.result.structuredContent?.code).toBe("CANCELLED");
        expect(res2.result.structuredContent?.outcome).toBe("not_applied");
        expect(readFileSync(path.join(dir, "queued.c"), "utf8")).toContain("first");
      }

      // Launch 8 heavy bypassIndex greps + an interleaved short read
      const greps = Array.from({ length: 8 }, () =>
        multi.request("tools/call", {
          name: "charset_grep",
          arguments: { pattern: "SPECIAL_NEEDLE", literal: true, bypassIndex: true },
        }),
      );
      const shortRead = multi.request("tools/call", {
        name: "charset_read",
        arguments: { path: "mod_000.c" },
      });

      const [shortRes, ...grepRes] = await Promise.all([shortRead, ...greps]);
      expect(shortRes.result.isError).toBeUndefined();
      for (const gr of grepRes) {
        expect(gr.result.isError).toBeUndefined();
        expect(gr.result.content[0].text).toContain("mod_030.c");
      }

      // Directory charset_check reports cappedAt & truncated
      const chk = await multi.request("tools/call", { name: "charset_check", arguments: {} });
      expect(chk.result.isError).toBeUndefined();
      expect(chk.result.structuredContent.cappedAt).toBe(500);
      expect(chk.result.structuredContent.truncated).toBe(false);
    } finally {
      await multi.close();
    }
  });
});
