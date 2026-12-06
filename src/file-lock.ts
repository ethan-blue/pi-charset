// Cooperative same-user cross-process file lock for pi-charset write/edit/patch/maintenance/undo critical sections.
// - Resolves deepest existing ancestor via realpath so directory aliases share one canonical lock key even for new files.
// - Acquires multi-file locks in strict sorted canonical-key order; rejects recursive and out-of-order nesting loudly.
// - Uses atomic OS mkdir(lockDir) + owner token verification; NEVER steals locks blindly by age.
// - Checks AbortSignal while waiting for contention and cleans up strictly owned locks in finally.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, realpath, rmdir, unlink, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { CharsetFault } from "./faults";
import { normalizePathKey } from "./path-key";

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const inProcessQueues = new Map<string, Promise<void>>();
const heldLockStack = new AsyncLocalStorage<readonly string[]>();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function getLockTimeoutMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override > 0) return override;
  const envVal = Number(process.env.PI_CHARSET_LOCK_TIMEOUT_MS);
  if (Number.isFinite(envVal) && envVal > 0) return envVal;
  return DEFAULT_LOCK_TIMEOUT_MS;
}

export function getCrossProcessLockRoot(): string {
  if (process.env.PI_CHARSET_LOCK_DIR && process.env.PI_CHARSET_LOCK_DIR.trim()) {
    return path.resolve(process.env.PI_CHARSET_LOCK_DIR.trim());
  }
  let userTag = "user";
  try {
    const info = os.userInfo();
    userTag = `${info.username}:${info.uid}`;
  } catch {
    userTag = process.env.USERNAME || process.env.USER || "user";
  }
  const digest = sha256Hex(userTag).slice(0, 16);
  return path.join(os.tmpdir(), `pi-charset-locks-${digest}`);
}

/**
 * Resolve the deepest existing ancestor via `realpath` and re-attach remaining normalized segments.
 * Prevents simple directory symlink/junction/case aliases from splitting lock keys for new or existing paths.
 */
export async function canonicalLockPath(absPath: string): Promise<string> {
  let cur = path.resolve(absPath);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = await realpath(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(absPath);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export async function canonicalLockKey(absPath: string): Promise<string> {
  return normalizePathKey(await canonicalLockPath(absPath));
}

export function lockDirPathForKey(canonicalKey: string): string {
  const hash = sha256Hex(canonicalKey).slice(0, 32);
  return path.join(getCrossProcessLockRoot(), `${hash}.lock`);
}

interface LockOwnerRecord {
  readonly pid: number;
  readonly token: string;
  readonly createdAt: number;
}

async function acquireOsLockDir(
  canonicalKey: string,
  signal?: AbortSignal,
  timeoutMsOverride?: number,
): Promise<{ lockDir: string; token: string }> {
  const root = getCrossProcessLockRoot();
  await mkdir(root, { recursive: true, mode: 0o700 });
  const lockDir = lockDirPathForKey(canonicalKey);
  const ownerFile = path.join(lockDir, "owner.json");
  const token = randomBytes(12).toString("hex");
  const timeoutMs = getLockTimeoutMs(timeoutMsOverride);
  const deadline = Date.now() + timeoutMs;
  let backoff = 5;

  for (;;) {
    if (signal?.aborted) {
      throw new CharsetFault("[CANCELLED; not_applied] Operation cancelled while waiting for cooperative file lock.", {
        code: "CANCELLED",
        category: "conflict",
        phase: "validate",
        outcome: "not_applied",
        retryable: false,
        actionHint: "Retry the operation if it should still be applied.",
      });
    }
    try {
      await mkdir(lockDir, { mode: 0o700 });
      const record: LockOwnerRecord = { pid: process.pid, token, createdAt: Date.now() };
      try {
        await writeFile(ownerFile, JSON.stringify(record), { encoding: "utf8", flag: "wx", mode: 0o600 });
      } catch (writeErr) {
        await rmdir(lockDir).catch(() => undefined);
        throw writeErr;
      }
      return { lockDir, token };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
      if (Date.now() >= deadline) {
        throw new CharsetFault(
          `[LOCK_BUSY; not_applied] Timed out after ${timeoutMs}ms waiting for cooperative lock (${path.basename(lockDir)}). ` +
            `Another pi-charset process may be writing, or a crashed process left a stale lock directory. Verify no active writer before removing ${lockDir}.`,
          {
            code: "LOCK_BUSY",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: true,
            actionHint: "Retry shortly; if a process was force-killed, verify no active writer and remove the lock directory manually.",
          },
        );
      }
      const jitter = Math.floor(Math.random() * 6);
      const waitMs = Math.min(backoff + jitter, Math.max(1, deadline - Date.now()));
      await sleep(waitMs);
      backoff = Math.min(50, Math.round(backoff * 1.6));
    }
  }
}

async function releaseOsLockDir(lockDir: string, token: string): Promise<void> {
  const ownerFile = path.join(lockDir, "owner.json");
  try {
    const raw = await readFile(ownerFile, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockOwnerRecord>;
    // Only the recorded owner may release this lock directory; never delete an externally replaced lock.
    if (parsed.token !== token) return;
  } catch {
    return;
  }
  await unlink(ownerFile).catch(() => undefined);
  await rmdir(lockDir).catch(() => undefined);
}

function runInProcessQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const tail = inProcessQueues.get(key) ?? Promise.resolve();
  const run = tail.then(fn, fn);
  const guard = run.then(() => undefined, () => undefined);
  inProcessQueues.set(key, guard);
  return run.finally(() => {
    if (inProcessQueues.get(key) === guard) inProcessQueues.delete(key);
  });
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Acquire both in-process and same-user cross-process cooperative locks for `absPaths` in deterministic sorted order.
 * Rejects recursive acquisition of an already-held key and out-of-order nested locking to eliminate lock-order deadlocks.
 */
export async function withCooperativeFileLocks<T>(
  absPaths: readonly string[],
  fn: () => Promise<T>,
  opts?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<T> {
  const resolvedKeys = [...new Set(await Promise.all(absPaths.map(canonicalLockKey)))].sort(compareKeys);
  if (resolvedKeys.length === 0) return fn();

  const alreadyHeld = heldLockStack.getStore() ?? [];
  if (alreadyHeld.length > 0) {
    const heldSet = new Set(alreadyHeld);
    const maxHeld = alreadyHeld[alreadyHeld.length - 1];
    for (const k of resolvedKeys) {
      if (heldSet.has(k)) {
        throw new CharsetFault("[LOCK_ORDER_VIOLATION; not_applied] Recursive lock acquisition on the same canonical path is forbidden.", {
          code: "LOCK_INVARIANT_FAILED",
          category: "engine",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Internal lock ordering invariant violated; report this issue.",
        });
      }
      if (compareKeys(k, maxHeld) < 0) {
        throw new CharsetFault("[LOCK_ORDER_VIOLATION; not_applied] Out-of-order nested lock acquisition is forbidden.", {
          code: "LOCK_INVARIANT_FAILED",
          category: "engine",
          phase: "validate",
          outcome: "not_applied",
          retryable: false,
          actionHint: "Internal lock ordering invariant violated; report this issue.",
        });
      }
    }
  }

  const nextHeld = [...alreadyHeld, ...resolvedKeys].sort(compareKeys);
  const acquireRecursive = (idx: number): Promise<T> => {
    if (idx >= resolvedKeys.length) {
      if (opts?.signal?.aborted) {
        return Promise.reject(
          new CharsetFault("[CANCELLED; not_applied] Operation cancelled before entering critical section.", {
            code: "CANCELLED",
            category: "conflict",
            phase: "validate",
            outcome: "not_applied",
            retryable: false,
            actionHint: "Retry the operation if it should still be applied.",
          }),
        );
      }
      return heldLockStack.run(nextHeld, fn);
    }
    const key = resolvedKeys[idx];
    return runInProcessQueue(key, async () => {
      const held = await acquireOsLockDir(key, opts?.signal, opts?.timeoutMs);
      try {
        return await acquireRecursive(idx + 1);
      } finally {
        await releaseOsLockDir(held.lockDir, held.token);
      }
    });
  };

  return acquireRecursive(0);
}
