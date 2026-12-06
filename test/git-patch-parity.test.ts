import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { executeApplyPatch } from "../src/edit/apply-patch-core";
import { createReadScope } from "../src/operations";
import { clearJournal, undoWrite } from "../src/journal";

it("matches git apply and then restores the preimage across EOL, EOF, path and hunk variants", async () => {
  const dir = mkdtempSync(join(tmpdir(), "charset-git-parity-"));
  const git = (args: string[], input?: string) => execFileSync("git",
    ["-c", "core.autocrlf=false", "-c", "core.quotePath=false", "-c", "core.whitespace=cr-at-eol", ...args],
    { cwd: dir, encoding: "utf8", input });
  try {
    git(["init", "--quiet"]);
    const cases = [];
    for (const eol of ["\n", "\r\n"]) {
      for (const trailing of [false, true]) {
        for (const change of ["replace", "delete", "insert"]) {
          const path = join(dir, `源 [${cases.length}] file.c`);
          const rows = ["// 中文", "int a;", "int b;", "int c;"];
          const old = rows.join(eol) + (trailing ? eol : "");
          if (change === "replace") rows[1] = "int changed;";
          else if (change === "delete") rows.pop();
          else rows.push("// 新增");
          cases.push({ path, old, target: rows.join(eol) + (trailing ? eol : "") });
          writeFileSync(path, old);
        }
      }
    }
    git(["add", "--", "."]);
    for (const c of cases) writeFileSync(c.path, c.target);
    const patch = git(["diff", "--no-ext-diff", "--no-textconv", "--color=never"]);
    for (const c of cases) writeFileSync(c.path, c.old);
    git(["apply", "--whitespace=nowarn", "-"], patch);
    const native = cases.map(c => readFileSync(c.path));
    for (const c of cases) writeFileSync(c.path, c.old);
    const scope = createReadScope();
    await executeApplyPatch(dir, patch, scope);
    for (const [i, c] of cases.entries()) {
      expect(readFileSync(c.path)).toEqual(native[i]);
      expect(native[i]).toEqual(Buffer.from(c.target));
    }
    expect((await undoWrite(undefined, dir, scope)).ok).toBe(true);
    for (const c of cases) expect(readFileSync(c.path)).toEqual(Buffer.from(c.old));
  } finally {
    clearJournal();
    rmSync(dir, { recursive: true, force: true });
  }
});
