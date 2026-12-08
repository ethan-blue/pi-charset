// Persistent stdio JSON-RPC client connecting Pi's thin TypeScript adapter to the native Rust `pi-charset-mcp` core.
// Reuses a single long-lived child process per Pi session, verifies exact version parity on handshake,
// forwards AbortSignal as `notifications/cancelled`, recovers from crashes with bounded retries, and
// falls back transparently to the TypeScript reference core when unavailable or opted out (`PI_CHARSET_ENGINE=node`).
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveNativeMcpBinary } from "./setup/adapters";
import { PLUGIN_VERSION } from "./version";
import { IncidentRecorder } from "./diagnostics/incidents";

let nativeIncidents: IncidentRecorder | undefined;
function recordNativeIncident(code: string, operation: string, phase: string): void {
  nativeIncidents ??= new IncidentRecorder({ runtime: { client: "pi", backend: "rust-native" } });
  nativeIncidents.record({ code, operation, phase, outcome: "not_applied" });
}

const LIVE_CLIENTS = new Set<NativeCharsetClient>();
let exitHookRegistered = false;

function registerGlobalExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const c of LIVE_CLIENTS) {
      c.killNow();
    }
    LIVE_CLIENTS.clear();
  });
}

/** Gracefully close all active persistent native Rust clients (useful in tests before removing temp dirs on Windows). */
export async function disposeAllNativeClients(): Promise<void> {
  const all = [...LIVE_CLIENTS];
  await Promise.all(all.map((c) => c.close()));
}

export interface NativeToolResult {
  readonly isError: boolean;
  readonly text: string;
  readonly structuredContent?: Record<string, unknown>;
}

export interface NativeClientStatus {
  readonly engine: "rust-native" | "node";
  readonly binaryPath: string | null;
  readonly running: boolean;
  readonly version: string | null;
  readonly reason: string;
}

interface PendingRequest {
  resolve: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  cleanupAbort?: () => void;
}

const MAX_CRASHES_WINDOW_MS = 30_000;
const MAX_CRASHES_IN_WINDOW = 3;
const INIT_TIMEOUT_MS = 5_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

function makeAbortError(message = "Operation aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/** Resolve the native Rust binary, honoring `PI_CHARSET_ENGINE=node` and explicit `PI_CHARSET_RUST_MCP_BIN`. */
export function resolvePiNativeBinary(packageRoot?: string): string | null {
  if ((process.env.PI_CHARSET_ENGINE ?? "").trim().toLowerCase() === "node") return null;
  const override = process.env.PI_CHARSET_RUST_MCP_BIN?.trim();
  if (override) {
    return fs.existsSync(override) ? path.resolve(override) : null;
  }
  return resolveNativeMcpBinary(packageRoot);
}

export class NativeCharsetClient {
  private readonly cwd: string;
  private readonly binaryPath: string | null;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<boolean> | null = null;
  private verifiedVersion: string | null = null;
  private nextId = 1;
  private stdoutBuf = "";
  private pending = new Map<number, PendingRequest>();
  private crashTimestamps: number[] = [];
  private disabledReason: string | null = null;
  private closed = false;

  constructor(cwd: string, options?: { binaryPath?: string | null; packageRoot?: string }) {
    this.cwd = cwd;
    this.binaryPath = options?.binaryPath !== undefined
      ? options.binaryPath
      : resolvePiNativeBinary(options?.packageRoot);
    if (!this.binaryPath) {
      this.disabledReason = (process.env.PI_CHARSET_ENGINE ?? "").trim().toLowerCase() === "node"
        ? "opted out via PI_CHARSET_ENGINE=node"
        : "native binary not present for this platform";
    }
    LIVE_CLIENTS.add(this);
    registerGlobalExitHook();
  }

  status(): NativeClientStatus {
    const active = !this.disabledReason && !this.closed && this.binaryPath !== null;
    return {
      engine: active ? "rust-native" : "node",
      binaryPath: this.binaryPath,
      running: this.proc !== null && this.proc.exitCode === null,
      version: this.verifiedVersion,
      reason: this.disabledReason ?? (this.proc ? "persistent child connected" : "ready (lazy start)"),
    };
  }

  /** Ensure the persistent Rust child is spawned and version-verified; returns false to trigger clean TS fallback. */
  async ensureReady(): Promise<boolean> {
    if (this.closed || this.disabledReason || !this.binaryPath) return false;
    if (this.proc && this.proc.exitCode === null && this.verifiedVersion === PLUGIN_VERSION) {
      return true;
    }
    if (this.readyPromise) return this.readyPromise;

    this.readyPromise = this.startAndHandshake().finally(() => {
      this.readyPromise = null;
    });
    return this.readyPromise;
  }

  private async startAndHandshake(): Promise<boolean> {
    if (this.closed || this.disabledReason || !this.binaryPath) return false;
    const now = Date.now();
    this.crashTimestamps = this.crashTimestamps.filter((t) => now - t < MAX_CRASHES_WINDOW_MS);
    if (this.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
      this.disabledReason = "disabled after repeated child exits";
      return false;
    }

    this.killImmediate();
    this.stdoutBuf = "";

    let child: ChildProcessWithoutNullStreams;
    try {
      // Spawn with OS tmpdir as process cwd so Windows never locks a workspace directory handle via process CWD.
      // Every tool call passes its explicit workspace `cwd` argument.
      child = spawn(this.binaryPath, ["--cwd", this.cwd, "--client", "pi"], {
        cwd: os.tmpdir(),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      child.unref();
      (child.stdin as unknown as { unref?: () => void }).unref?.();
      (child.stdout as unknown as { unref?: () => void }).unref?.();
      (child.stderr as unknown as { unref?: () => void }).unref?.();
    } catch (err) {
      this.disabledReason = `spawn failed: ${err instanceof Error ? err.message : String(err)}`;
      recordNativeIncident("CLIENT_STARTUP_FAILED", "initialize", "startup");
      return false;
    }

    this.proc = child;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.resume();
    child.stdin.on("error", () => {
      if (this.proc === child) this.handleChildExit(child);
    });
    child.on("error", () => {
      if (this.proc === child) this.handleChildExit(child);
    });
    child.on("exit", () => {
      if (this.proc === child) this.handleChildExit(child);
    });

    try {
      const initMsg = await this.sendRawRequest(
        "initialize",
        {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "pi-charset-extension", version: PLUGIN_VERSION },
        },
        undefined,
        INIT_TIMEOUT_MS,
      );
      const result = initMsg.result as { serverInfo?: { engine?: string; version?: string } } | undefined;
      const engine = result?.serverInfo?.engine;
      const version = result?.serverInfo?.version;
      if (engine !== "rust-native" || version !== PLUGIN_VERSION) {
        recordNativeIncident("CLIENT_STARTUP_FAILED", "initialize", "startup");
        this.disabledReason = `native binary version/engine mismatch (got engine=${String(engine)} version=${String(version)}, expected rust-native ${PLUGIN_VERSION})`;
        this.killImmediate();
        return false;
      }
      this.verifiedVersion = version;
      return true;
    } catch {
      if (!this.closed && this.proc === child) recordNativeIncident("CLIENT_STARTUP_FAILED", "initialize", "startup");
      this.crashTimestamps.push(Date.now());
      this.killImmediate();
      return false;
    }
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let nl: number;
    while ((nl = this.stdoutBuf.indexOf("\n")) !== -1) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        recordNativeIncident("MCP_PROTOCOL_ERROR", "unknown", "transport");
        continue;
      }
      const id = typeof msg.id === "number" ? msg.id : null;
      if (id === null) continue;
      const entry = this.pending.get(id);
      if (entry) {
        this.pending.delete(id);
        entry.cleanupAbort?.();
        entry.resolve(msg);
      }
    }
  }

  private handleChildExit(child: ChildProcessWithoutNullStreams): void {
    if (this.proc === child) {
      this.proc = null;
      this.verifiedVersion = null;
    }
    if (!this.closed) {
      this.crashTimestamps.push(Date.now());
    }
    const err = new Error("Native pi-charset-mcp process exited");
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  private sendRawRequest(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const child = this.proc;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      return Promise.reject(new Error("Native pi-charset-mcp process is not running"));
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanupAbort?.();
        this.sendCancelNotification(id);
        reject(new Error(`Native MCP timeout after ${timeoutMs}ms (${method})`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        cleanupAbort();
        this.sendCancelNotification(id);
        reject(makeAbortError());
      };

      const cleanupAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (this.proc === child && this.pending.size === 0) child.unref();
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, { resolve, reject, cleanupAbort });
      // A headless Pi turn may have no other referenced handles while waiting for stdio.
      child.ref();
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        cleanupAbort();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendCancelNotification(requestId: number): void {
    const child = this.proc;
    if (!child || child.exitCode !== null || child.stdin.destroyed) return;
    try {
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } })}\n`,
      );
    } catch {
      // Best-effort cancellation on closing pipe.
    }
  }

  /**
   * Call a tool on the persistent native Rust MCP server.
   * Returns `null` when the native core is unavailable or failed transport so the caller can fall back to TS.
   * Propagates `AbortError` immediately when `signal` is aborted.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<NativeToolResult | null> {
    if (signal?.aborted) throw makeAbortError();
    if (!(await this.ensureReady())) return null;

    try {
      const msg = await this.sendRawRequest("tools/call", { name, arguments: args }, signal);
      if (msg.error && typeof msg.error === "object") {
        recordNativeIncident("MCP_PROTOCOL_ERROR", name.replace(/^charset_/, ""), "transport");
        const em = (msg.error as { message?: string }).message ?? "Native JSON-RPC error";
        return { isError: true, text: em };
      }
      const res = msg.result as {
        isError?: boolean;
        content?: Array<{ type?: string; text?: string }>;
        structuredContent?: Record<string, unknown>;
      } | undefined;
      if (!res) return null;
      const text = (res.content ?? [])
        .filter((p) => p.type === "text" && typeof p.text === "string")
        .map((p) => p.text as string)
        .join("\n");
      return {
        isError: res.isError === true,
        text,
        structuredContent: res.structuredContent,
      };
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      if (!this.closed && !(err instanceof Error && err.message.endsWith("client reset"))) {
        recordNativeIncident("MCP_PROTOCOL_ERROR", name.replace(/^charset_/, ""), "transport");
      }
      return null;
    }
  }

  /** @internal Immediate synchronous termination used by the global process exit hook. */
  killNow(): void {
    this.killImmediate();
  }

  private killImmediate(): void {
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch { /* ignore */ }
    if (child.exitCode === null) {
      try {
        child.kill();
      } catch { /* ignore */ }
    }
  }

  private rejectAllPending(reason: string): void {
    const err = new Error(reason);
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      entry.cleanupAbort?.();
      entry.reject(err);
    }
  }

  /** Restartable graceful shutdown (e.g. on Pi `/reload`): closes the current child so the next call respawns fresh. */
  async reset(): Promise<void> {
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    this.crashTimestamps = [];
    this.rejectAllPending("Native pi-charset-mcp client reset");
    if (!child) return;
    await this.gracefulStop(child);
  }

  async close(): Promise<void> {
    this.closed = true;
    LIVE_CLIENTS.delete(this);
    const child = this.proc;
    this.proc = null;
    this.verifiedVersion = null;
    this.rejectAllPending("Native pi-charset-mcp client closed");
    if (!child) return;
    await this.gracefulStop(child);
  }

  private gracefulStop(child: ChildProcessWithoutNullStreams): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve();
      }, 1500);
      timer.unref?.();
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.stdin.end();
      } catch {
        try { child.kill(); } catch { /* ignore */ }
        clearTimeout(timer);
        resolve();
      }
    });
  }
}
