// Pure path resolution helpers shared across Pi tools and the standalone stdio MCP server.
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { EditError } from "./diagnostics";

export function resolveEditPath(input: string, cwd: string): string {
  let file = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32") {
    const drive = file.includes("\\") ? null : file.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) file = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (file === "~") file = homedir();
  else if (file.startsWith("~/") || (process.platform === "win32" && file.startsWith("~\\"))) {
    file = path.join(homedir(), file.slice(2));
  }
  if (file.startsWith("file://")) file = fileURLToPath(file);
  if (!file.trim()) throw new EditError("INVALID_INPUT", "A file path is required.");
  return path.resolve(cwd, file);
}

const fileExists = (p: string) => access(p, constants.F_OK).then(() => true, () => false);

/**
 * Resolve a read path with full parity to Pi's native `resolveReadPathAsync`:
 * handles `@`, `~`, Unicode spaces, WSL `/mnt/c/`, plus macOS NFD, curly apostrophe, and narrow AM/PM screenshot names.
 */
export async function resolveReadPathCompat(input: string, cwd: string): Promise<string> {
  const resolved = resolveEditPath(input, cwd);
  if (await fileExists(resolved)) return resolved;
  const amPmVariant = resolved.replace(/ (AM|PM)\./g, "\u202F$1.");
  if (amPmVariant !== resolved && await fileExists(amPmVariant)) return amPmVariant;
  const nfdVariant = resolved.normalize("NFD");
  if (nfdVariant !== resolved && await fileExists(nfdVariant)) return nfdVariant;
  const curlyVariant = resolved.replace(/'/g, "\u2019");
  if (curlyVariant !== resolved && await fileExists(curlyVariant)) return curlyVariant;
  const nfdCurlyVariant = curlyVariant.normalize("NFD");
  if (nfdCurlyVariant !== resolved && await fileExists(nfdCurlyVariant)) return nfdCurlyVariant;
  return resolved;
}
