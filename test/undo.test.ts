import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { createCharsetEditDefinition } from "../src/edit/tool";
import { createReadScope, makeReadOperations, makeWriteOperations } from "../src/operations";
import { clearJournal, journalEntries, undoWrite } from "../src/journal";
import { clearEncodingNotes, drainEncodingNotes } from "../src/notify";
import { clearConfigCache } from "../src/config";
import { clearClassifyCache } from "../src/encoding/classify";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "charset-undo-"));
  clearJournal(); clearConfigCache(); clearClassifyCache(); clearEncodingNotes();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const gbk = (t: string) => iconv.encode(t, "GBK");
const edit = (file: string, oldText: string, newText: string, scope = createReadScope()) =>
  createCharsetEditDefinition(dir, scope).execute("e", { path: file, edits: [{ oldText, newText }] }, undefined, undefined, { cwd: dir } as never);

describe("session undo journal", () => {
  it("restores the bytes before a write and before an edit, most recent first", async () => {
    const file = join(dir, "a.c");
    const original = gbk("int a = 1; // 中文\r\n");
    writeFileSync(file, original);
    const w = makeWriteOperations();
    await w.writeFile(file, "int a = 2; // 中文\r\n");
    expect(readFileSync(file)).toEqual(gbk("int a = 2; // 中文\r\n"));
    const scope = createReadScope();
    await makeReadOperations((k, h) => scope.baselines.set(k, h)).readFile(file);
    await edit(file, "int a = 2;", "int a = 3;", scope);
    expect(readFileSync(file)).toEqual(gbk("int a = 3; // 中文\r\n"));
    expect(journalEntries().map((e) => e.op)).toEqual(["edit", "write"]);

    const first = await undoWrite(undefined, dir, scope);
    expect(first.ok).toBe(true);
    expect(readFileSync(file)).toEqual(gbk("int a = 2; // 中文\r\n"));
    const second = await undoWrite(file, dir, scope);
    expect(second.ok).toBe(true);
    expect(readFileSync(file)).toEqual(original);
    expect(journalEntries()).toEqual([]);
    const none = await undoWrite(undefined, dir, scope);
    expect(none.ok).toBe(false);
  });

  it("removes a file the extension created", async () => {
    const file = join(dir, "new.c");
    await makeWriteOperations().writeFile(file, "int a = 1;\r\n");
    expect(existsSync(file)).toBe(true);
    const result = await undoWrite(file, dir, createReadScope());
    expect(result).toMatchObject({ ok: true, action: "removed" });
    expect(existsSync(file)).toBe(false);
  });

  it("refuses to undo when the file changed or disappeared after the write, keeping newer work", async () => {
    const file = join(dir, "b.c");
    writeFileSync(file, "x\n");
    await makeWriteOperations().writeFile(file, "y\n");
    writeFileSync(file, "user work\n");
    const changed = await undoWrite(file, dir, createReadScope());
    expect(changed.ok).toBe(false);
    if (changed.ok) throw new Error("unreachable");
    expect(changed.reason).toMatch(/又有了修改/);
    expect(readFileSync(file, "utf8")).toBe("user work\n");
    rmSync(file);
    const gone = await undoWrite(file, dir, createReadScope());
    expect(gone.ok).toBe(false);
    if (gone.ok) throw new Error("unreachable");
    expect(gone.reason).toMatch(/已被删除/);
    expect(existsSync(file)).toBe(false);
  });

  it("updates the observed version after undo so a following edit is not stale", async () => {
    const file = join(dir, "c.c");
    const original = gbk("int value = 1; // 注释\r\n");
    writeFileSync(file, original);
    const scope = createReadScope();
    const reader = makeReadOperations((k, h) => scope.baselines.set(k, h));
    await reader.readFile(file);
    await edit(file, "value = 1", "value = 2", scope);
    await new Promise((r) => setTimeout(r, 50));
    const undone = await undoWrite(file, dir, scope);
    expect(undone.ok).toBe(true);
    expect(readFileSync(file)).toEqual(original);
    await expect(edit(file, "value = 1", "value = 3", scope)).resolves.toBeDefined();
    expect(readFileSync(file)).toEqual(gbk("int value = 3; // 注释\r\n"));
  });

  it("autoCommit commits only the file the extension wrote, leaving other staged work staged", async () => {
    const hasGit = (() => { try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();
    if (!hasGit) return;
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "pi-charset test"], { cwd: dir });
    writeFileSync(join(dir, "base.txt"), "base\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "GBK", autoCommit: true }));
    writeFileSync(join(dir, "staged.txt"), "user staged\n");
    execFileSync("git", ["add", "staged.txt"], { cwd: dir });

    const target = join(dir, "t.c");
    writeFileSync(target, gbk("int a = 1; // 中文\r\n"));
    const w = makeWriteOperations();
    await w.writeFile(target, "int a = 2; // 中文\r\n");
    await new Promise((r) => setTimeout(r, 1500));
    const committed = execFileSync("git", ["show", "--name-only", "--format=", "HEAD"], { cwd: dir, encoding: "utf8" }).trim().split("\n");
    expect(committed).toEqual(["t.c"]);
    expect(execFileSync("git", ["log", "-1", "--format=%s"], { cwd: dir, encoding: "utf8" }).trim()).toBe("pi-charset: write t.c");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: dir, encoding: "utf8" })).toContain("A  staged.txt");
    expect(drainEncodingNotes(target).some((n) => /autoCommit/.test(n))).toBe(false);
  });

  it("reports a failed autoCommit as a notice and never fails the write", async () => {
    writeFileSync(join(dir, ".pi-charset.json"), JSON.stringify({ sourceEncoding: "UTF-8", autoCommit: true }));
    const target = join(dir, "d.txt");
    writeFileSync(target, "x\n");
    await makeWriteOperations().writeFile(target, "y\n");
    await new Promise((r) => setTimeout(r, 800));
    expect(readFileSync(target, "utf8")).toBe("y\n");
    expect(drainEncodingNotes(target).some((n) => /autoCommit/.test(n))).toBe(true);
  });
});

describe.skipIf(process.platform !== "win32")("undo with a different spelling of the same path", () => {
  it("finds the journal entry through a junction alias of the real directory", async () => {
    const real = join(dir, "real");
    mkdirSync(real);
    const alias = join(dir, "alias");
    execFileSync("cmd", ["/c", "mklink", "/J", alias, real], { stdio: "ignore" });
    const realFile = join(real, "j.c");
    writeFileSync(realFile, "x\n");
    await makeWriteOperations().writeFile(realFile, "y\n");
    // The entry stores the real spelling; the lookup arrives through the junction, which only the canonical key matches.
    const result = await undoWrite(join(alias, "j.c"), dir, createReadScope());
    expect(result.ok).toBe(true);
    expect(readFileSync(join(real, "j.c"), "utf8")).toBe("x\n");
  });
});
