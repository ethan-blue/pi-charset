// Exhaustive 3-writer finite state-space model checking for cooperative locking vs unlocked CAS race.
// Proves that without cross-process locking an interleaving exists where two writers both commit from v0,
// while under cooperative locking zero reachable states violate single-winner linearizability.
import { describe, expect, it } from "vitest";

type Step = "init" | "locked" | "checked" | "committed" | "stale";

interface ModelState {
  readonly diskVersion: number;
  readonly lockHolder: number; // -1 = free, 0..2 = writer id
  readonly writers: readonly Step[];
  readonly commitsFromV0: number;
}

function encodeState(s: ModelState): string {
  return `${s.diskVersion}|${s.lockHolder}|${s.writers.join(",")}|${s.commitsFromV0}`;
}

function explore(useLock: boolean): { visited: number; violations: number; terminalStates: number } {
  const start: ModelState = {
    diskVersion: 0,
    lockHolder: -1,
    writers: ["init", "init", "init"],
    commitsFromV0: 0,
  };
  const seen = new Set<string>([encodeState(start)]);
  const queue: ModelState[] = [start];
  let violations = 0;
  let terminalStates = 0;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (cur.commitsFromV0 > 1) violations++;

    let moved = false;
    for (let w = 0; w < 3; w++) {
      const st = cur.writers[w];
      const nextWriters = [...cur.writers];
      let next: ModelState | null = null;

      if (useLock) {
        if (st === "init" && cur.lockHolder === -1) {
          nextWriters[w] = "locked";
          next = { ...cur, lockHolder: w, writers: nextWriters };
        } else if (st === "locked" && cur.lockHolder === w) {
          if (cur.diskVersion === 0) {
            nextWriters[w] = "checked";
            next = { ...cur, writers: nextWriters };
          } else {
            nextWriters[w] = "stale";
            next = { ...cur, lockHolder: -1, writers: nextWriters };
          }
        } else if (st === "checked" && cur.lockHolder === w) {
          nextWriters[w] = "committed";
          next = {
            diskVersion: cur.diskVersion + 1,
            lockHolder: -1,
            writers: nextWriters,
            commitsFromV0: cur.commitsFromV0 + 1,
          };
        }
      } else {
        // Unlocked model: check version and rename are two separate non-atomic steps.
        if (st === "init") {
          if (cur.diskVersion === 0) {
            nextWriters[w] = "checked";
            next = { ...cur, writers: nextWriters };
          } else {
            nextWriters[w] = "stale";
            next = { ...cur, writers: nextWriters };
          }
        } else if (st === "checked") {
          nextWriters[w] = "committed";
          next = {
            diskVersion: cur.diskVersion + 1,
            lockHolder: -1,
            writers: nextWriters,
            commitsFromV0: cur.commitsFromV0 + 1,
          };
        }
      }

      if (next) {
        moved = true;
        const key = encodeState(next);
        if (!seen.has(key)) {
          seen.add(key);
          queue.push(next);
        }
      }
    }

    if (!moved) {
      terminalStates++;
      if (useLock) {
        const committed = cur.writers.filter((w) => w === "committed").length;
        const stale = cur.writers.filter((w) => w === "stale").length;
        if (committed !== 1 || stale !== 2 || cur.lockHolder !== -1) {
          violations++;
        }
      }
    }
  }

  return { visited: seen.size, violations, terminalStates };
}

describe("3-writer finite state-space concurrency model", () => {
  it("demonstrates unlocked check-then-rename violates single-winner invariant, while locked model has 0 violations", () => {
    const unlocked = explore(false);
    expect(unlocked.violations).toBeGreaterThan(0);

    const locked = explore(true);
    expect(locked.visited).toBeGreaterThan(10);
    expect(locked.terminalStates).toBeGreaterThan(0);
    expect(locked.violations).toBe(0);
  });
});
