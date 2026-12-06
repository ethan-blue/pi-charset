---
description: Audit workspace file encodings and preview a .pi-charset.json configuration
argument-hint: "[target-dir]"
---
Inspect the file-encoding and line-ending profile of `${1:-.}` before making any configuration changes:

1. Check existing project declarations (`.editorconfig`, `.gitattributes`, `pom.xml`, `CMakeLists.txt`) and run `/charset-scan` + `/charset-scan --damaged` (or `npx pi-charset scan ${1:-.} --damaged`) to detect `UNKNOWN` files or pre-existing `U+FFFD` / mojibake damage.
2. Preview the recommended `.pi-charset.json` without writing to disk via `/charset-init --dry-run` (or preset templates: `embedded-c`, `legacy-java-web`, `mixed-repo`, `all-utf8`).
3. Summarize the detected encodings, line-ending styles (`CRLF` vs `LF` vs `MIXED`), any damaged or `UNKNOWN` files, and the proposed `.pi-charset.json` (plus optional `npx pi-charset check --staged` CI gate), then wait for confirmation before writing `.pi-charset.json`.
