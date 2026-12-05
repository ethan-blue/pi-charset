// Unified stat-based file evidence shared across classify, config, sibling inference, and grep caches.
// Comparing (dev, ino, size, mtimeMs, ctimeMs) catches same-millisecond equal-length rewrites and atomic inode replacements.

export interface FileStamp {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

export interface StatLike {
  readonly dev?: number;
  readonly ino?: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs?: number;
}

export function stampFromStat(st: StatLike): FileStamp {
  return {
    dev: st.dev ?? 0,
    ino: st.ino ?? 0,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ctimeMs: st.ctimeMs ?? 0,
  };
}

export function sameFileStamp(a: FileStamp, b: FileStamp): boolean {
  return (
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}

export function fileStampKey(st: FileStamp): string {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}
