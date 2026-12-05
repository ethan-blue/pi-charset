// Session undo journal, modelled on Aider's /undo: only writes this extension made in this session are
// undoable, and only while the file is unchanged since that write. Nothing here touches git history; the
// optional auto-commit is a separate, opt-in step that commits only the file this extension wrote.
import { execFile } from "node:child_process";
import { readFile, realpath, unlink } from "node:fs/promises";
import * as path from "node:path";
import type { ReadScope } from "./operations";
import { createHash } from "node:crypto";
import type { ResolvedConfig } from "./config";

export type JournalOp = "write" | "edit";

export interface JournalEntry {
  readonly id: number;
  readonly op: JournalOp;
  readonly absPath: string;
  /** Canonical key, so a short (8.3) or differently cased spelling of the same file still matches. */
  readonly key: string;
  /** Bytes before the write; null when the write created the file, so undo removes it again. */
  readonly before: Buffer | null;
  readonly after: Buffer;
  readonly time: number;
}

const MAX_ENTRIES = 64;
const entries: JournalEntry[] = [];
let nextId = 1;

const sha1 = (buf: Buffer) => createHash("sha1").update(buf).digest("hex");

/** Record a verified write so /charset-undo can restore the previous bytes. */
export async function recordWrite(absPath: string, before: Buffer | null, after: Buffer, op: JournalOp): Promise<JournalEntry> {
  const { canonicalKey } = await import("./operations");
  const entry: JournalEntry = { id: nextId++, op, absPath, key: await canonicalKey(absPath), before, after, time: Date.now() };
  entries.push(entry);
  if (entries.length > MAX_ENTRIES) entries.splice(0, entries.length - MAX_ENTRIES);
  return entry;
}

export function journalEntries(): readonly JournalEntry[] {
  return entries.slice().reverse();
}

export function clearJournal(): void {
  entries.length = 0;
}

export type UndoResult =
  | { ok: true; entry: JournalEntry; action: "restored" | "removed" }
  | { ok: false; reason: string; entry?: JournalEntry };

/**
 * Undo the most recent write, or the most recent write to one path. The guards mirror Aider's: a file that
 * changed or disappeared after our write is left alone, because it may hold newer work.
 */
export async function undoWrite(target: string | undefined, cwd: string, scope: ReadScope): Promise<UndoResult> {
  let entry: JournalEntry | undefined;
  if (target) {
    const resolved = path.resolve(cwd, target);
    entry = entries.find((e) => path.resolve(e.absPath) === resolved);
    if (!entry) {
      // A different spelling of the same file (short name, case, junction) resolves to the same key.
      const { canonicalKey } = await import("./operations");
      const wanted = await canonicalKey(resolved).catch(() => null);
      if (wanted) entry = entries.find((e) => e.key === wanted);
    }
  } else {
    entry = entries.at(-1);
  }
  if (!entry) return { ok: false, reason: target ? `没有找到对 ${target} 的写入记录。` : "本会话还没有可撤销的写入。" };
  let current: Buffer | null;
  try {
    current = await readFile(entry.absPath);
  } catch {
    current = null;
  }
  if (current === null) {
    return { ok: false, entry, reason: `文件在写入后已被删除，未撤销：${entry.absPath}` };
  }
  if (sha1(current) !== sha1(entry.after)) {
    return { ok: false, entry, reason: `文件在写入后又有了修改（可能含未保存的工作），未撤销：${entry.absPath}` };
  }
  // Lazy imports keep operations.ts free of a cycle back into this module.
  const { atomicReplace, rememberObserved } = await import("./operations");
  try {
    if (entry.before === null) {
      await unlink(entry.absPath);
    } else {
      // The replacement is compared against the bytes we just read, so a concurrent writer wins over the undo.
      await atomicReplace(entry.absPath, entry.before, current);
    }
  } catch (error) {
    return { ok: false, entry, reason: `恢复失败，磁盘状态未确认，请手动检查：${(error as Error).message}` };
  }
  const after = entry.before === null ? null : await readFile(entry.absPath).catch(() => null);
  if (entry.before !== null && (!after || !after.equals(entry.before))) {
    return { ok: false, entry, reason: `恢复后回读与写入前的内容不一致，请手动检查：${entry.absPath}` };
  }
  // Keep the session's observed version in step with the restored bytes so the next edit is not stale.
  const { invalidateClassifyCache } = await import("./encoding/classify");
  invalidateClassifyCache(entry.absPath);
  if (entry.before !== null) await rememberObserved(entry.absPath, entry.before, scope);
  entries.splice(entries.indexOf(entry), 1);
  return { ok: true, entry, action: entry.before === null ? "removed" : "restored" };
}

const workTreeDirs = new Map<string, boolean>();

async function insideWorkTree(dir: string): Promise<boolean> {
  const cached = workTreeDirs.get(dir);
  if (cached !== undefined) return cached;
  const inside = await new Promise<boolean>((resolve) => {
    execFile("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, windowsHide: true, timeout: 5000 }, (err, stdout) => {
      resolve(!err && stdout.trim() === "true");
    });
  });
  if (workTreeDirs.size > 500) workTreeDirs.clear();
  workTreeDirs.set(dir, inside);
  return inside;
}

function git(dir: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: dir, windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

/**
 * Opt-in Aider-style auto-commit: stage and commit only the file this extension wrote, with a path-limited
 * commit so the user's other staged work stays staged. Failures become notices; the write already succeeded.
 */
export async function autoCommit(absPath: string, rule: ResolvedConfig | null, op: JournalOp, notify: (note: string) => void): Promise<void> {
  if (!rule?.autoCommit) return;
  const dir = path.dirname(absPath);
  try {
    if (!(await insideWorkTree(dir))) {
      notify(`autoCommit 已启用，但 ${dir} 不在 git 工作树内，未提交。`);
      return;
    }
    await git(dir, ["add", "--", absPath]);
    // realpath resolves 8.3 short names and junctions, so the relative path git reports matches the toplevel.
    const relative = path.relative((await git(dir, ["rev-parse", "--show-toplevel"])).trim(), await realpath(absPath)).replace(/\\/g, "/");
    await git(dir, ["commit", "-q", "-m", `pi-charset: ${op} ${relative}`, "--", relative]);
  } catch (error) {
    notify(`autoCommit 提交 ${path.basename(absPath)} 失败：${(error as Error).message}`);
  }
}

export const UNDO_USAGE = `用法: /charset-undo [list | <序号> | <路径>]
不带参数撤销本会话最近一次写入（恢复写入前的字节；新建文件则删除）。
文件在写入后若有新改动或已被删除，拒绝撤销。只记录本扩展在本会话中的 write / edit。`;
