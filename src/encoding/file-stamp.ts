// Unified stat-based file evidence shared across classify, config, sibling inference, decoded-read, and grep caches.
// Comparing (dev, ino, size, mtimeMs, ctimeMs, plus nanosecond timestamps when available) catches same-millisecond rewrites and atomic inode replacements.

export interface FileStamp {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly mtimeNs?: bigint;
  readonly ctimeNs?: bigint;
}

export interface StatLike {
  readonly dev?: number | bigint;
  readonly ino?: number | bigint;
  readonly size: number | bigint;
  readonly mtimeMs: number | bigint;
  readonly ctimeMs?: number | bigint;
  readonly mtimeNs?: bigint;
  readonly ctimeNs?: bigint;
}

export function stampFromStat(st: StatLike): FileStamp {
  return {
    dev: Number(st.dev ?? 0),
    ino: Number(st.ino ?? 0),
    size: Number(st.size),
    mtimeMs: Number(st.mtimeMs),
    ctimeMs: Number(st.ctimeMs ?? 0),
    ...(st.mtimeNs !== undefined ? { mtimeNs: st.mtimeNs } : {}),
    ...(st.ctimeNs !== undefined ? { ctimeNs: st.ctimeNs } : {}),
  };
}

export function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
  if (
    a.size !== b.size ||
    a.mtimeMs !== b.mtimeMs ||
    a.ctimeMs !== b.ctimeMs ||
    a.ino !== b.ino ||
    a.dev !== b.dev
  ) {
    return false;
  }
  if (a.mtimeNs !== undefined && b.mtimeNs !== undefined && a.mtimeNs !== b.mtimeNs) return false;
  if (a.ctimeNs !== undefined && b.ctimeNs !== undefined && a.ctimeNs !== b.ctimeNs) return false;
  return true;
}

export function fileStampKey(st: FileStamp): string {
  const m = st.mtimeNs !== undefined ? st.mtimeNs.toString() : String(st.mtimeMs);
  const c = st.ctimeNs !== undefined ? st.ctimeNs.toString() : String(st.ctimeMs);
  return `${st.dev}:${st.ino}:${st.size}:${m}:${c}`;
}
