import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope } from "../src/operations";

describe.skipIf(process.platform !== "win32")("native Windows sharing violation", () => {
  it("keeps original bytes and removes the temporary file when a real share lock outlasts retries", { timeout: 15_000 }, async () => {
    const root = mkdtempSync(join(tmpdir(), "charset-share-"));
    const file = join(root, "共享.c");
    const original = Buffer.from("value=1\r\n");
    writeFileSync(file, original);
    const holder = spawn("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; " +
      "$f=[IO.File]::Open($env:CHARSET_LOCK_FILE,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read); " +
      "try { [Console]::WriteLine('READY'); [void][Console]::ReadLine() } finally { $f.Dispose() }",
    ], { env: { ...process.env, CHARSET_LOCK_FILE: file }, windowsHide: true });
    const closed = once(holder, "close");
    void closed.catch(() => undefined);
    const ready = new Promise<void>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      holder.stdout.setEncoding("utf8").on("data", (data: string) => {
        stdout += data;
        if (stdout.includes("READY")) resolve();
      });
      holder.stderr.setEncoding("utf8").on("data", (data: string) => { stderr += data; });
      holder.once("error", reject);
      holder.once("close", (code) => reject(new Error(`Lock helper exited early (${code}): ${stderr}`)));
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([ready, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Windows file-lock helper did not become ready.")), 8_000);
      })]);
      const tool = createCharsetEditDefinition(root, createReadScope());
      const input = { path: file, edits: [{ oldText: "value=1", newText: "value=2" }] };
      const execute = () => tool.execute("native", input, undefined, undefined, undefined as never);
      await expect(execute()).rejects.toThrow("COMMIT_UNKNOWN");
      expect(readFileSync(file)).toEqual(original);
      expect(readdirSync(root)).toEqual(["共享.c"]);
      holder.stdin.end("\n");
      await closed;
      await execute();
      expect(readFileSync(file, "utf8")).toBe("value=2\r\n");
    } finally {
      clearTimeout(timer);
      if (holder.exitCode === null) holder.kill();
      await closed.catch(() => undefined);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
