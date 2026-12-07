// Unified stat-based file evidence shared across classify, config, sibling inference, decoded-read, and grep caches.
// Keeps full-width 64-bit BigInt (dev, ino) identities so high NTFS/ext/XFS inode numbers never collide via IEEE-754 rounding.

export interface FileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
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

/** Convert a stat dev/ino field to an exact BigInt; rejects imprecise (>2^53) numeric identities loudly. */
export function toExactBigIntId(value: number | bigint | undefined, field: "dev" | "ino"): bigint {
  if (value === undefined) return 0n;
  if (typeof value === "bigint") return value;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`Imprecise numeric ${field} identity (${value}); collect stats with { bigint: true }.`);
  }
  return BigInt(value);
}

export function stampFromStat(st: StatLike): FileStamp {
  return {
    dev: toExactBigIntId(st.dev, "dev"),
    ino: toExactBigIntId(st.ino, "ino"),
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
  return `${st.dev.toString()}:${st.ino.toString()}:${st.size}:${m}:${c}`;
}
