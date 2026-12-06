// Tests for Host Adapter Registry (`src/setup/adapters.ts`) and CLI `setup` / `doctor --json` / `doctor --fix`
// inside isolated temporary HOME directories (never touches real user settings).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { inspectClients, repairDegradedRegistrations, runSetup } from "../src/setup/adapters";

const CLI_BIN = path.resolve(process.cwd(), "tools", "pi-charset-cli.mjs");
const MCP_ENTRY = path.resolve(process.cwd(), "tools", "pi-charset-mcp.mjs");

let fakeHome: string;
let stateDir: string;

beforeEach(() => {
  fakeHome = mkdtempSync(path.join(tmpdir(), "charset-home-"));
  stateDir = path.join(fakeHome, ".state-backups");
});

afterEach(() => {
  rmSync(fakeHome, { recursive: true, force: true });
});

describe("Host adapter setup, idempotency, non-destructive merge, rollback, uninstall, and doctor", () => {
  it("non-destructively registers Codex TOML & Antigravity JSON with absolute entrypoints, preserves third-party servers, and stays idempotent", () => {
    // Seed existing Codex TOML and Antigravity JSON with third-party MCP servers & comments.
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    writeFileSync(
      codexToml,
      [
        '# User settings comment',
        'model = "gpt-5"',
        '',
        '[mcp_servers.other-tool]',
        'command = "node"',
        'args = ["/opt/other.js"]',
        '',
      ].join("\n"),
      "utf8",
    );

    mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
    const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    writeFileSync(
      agyJson,
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "python", args: ["srv.py"] } } }, null, 2),
      "utf8",
    );

    // 1. Dry-run makes zero mutations.
    const dry = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, dryRun: true });
    expect(dry.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).not.toContain("pi-charset");
    expect(readFileSync(agyJson, "utf8")).not.toContain("pi-charset");

    // 2. Real setup registers both Codex and Antigravity AND runs live GBK/CRLF smoke test!
    const first = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
    expect(first.ok).toBe(true);
    expect(first.smoke?.ok).toBe(true);
    expect(first.results.map((r) => [r.id, r.action, r.status])).toEqual([
      ["codex", "registered", "handshake_verified"],
      ["agy", "registered", "handshake_verified"],
    ]);

    // Verify permanent absolute node + mcpEntryPath, inherited host approval policy (no forced blanket approve), and preservation of third-party settings.
    const tomlAfter = readFileSync(codexToml, "utf8");
    expect(tomlAfter).toContain("# User settings comment");
    expect(tomlAfter).toContain("[mcp_servers.other-tool]");
    expect(tomlAfter).toContain("[mcp_servers.pi-charset]");
    expect(tomlAfter).toContain(JSON.stringify(process.execPath));
    expect(tomlAfter).not.toContain('default_tools_approval_mode = "approve"');

    const jsonAfter = JSON.parse(readFileSync(agyJson, "utf8"));
    expect(jsonAfter.theme).toBe("dark");
    expect(jsonAfter.mcpServers.existing).toEqual({ command: "python", args: ["srv.py"] });
    expect(jsonAfter.mcpServers["pi-charset"].command).toBe(process.execPath);
    expect(jsonAfter.mcpServers["pi-charset"].args[0]).toBe(MCP_ENTRY);

    // 3. Re-running setup is strictly idempotent (`action: "unchanged"`).
    const second = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(second.ok).toBe(true);
    expect(second.results.every((r) => r.action === "unchanged")).toBe(true);

    // 4. Uninstall removes ONLY pi-charset and keeps third-party servers intact.
    const uninst = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, uninstall: true });
    expect(uninst.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).toContain("[mcp_servers.other-tool]");
    expect(readFileSync(codexToml, "utf8")).not.toContain("[mcp_servers.pi-charset]");
    const jsonAfterUninst = JSON.parse(readFileSync(agyJson, "utf8"));
    expect(jsonAfterUninst.mcpServers.existing).toEqual({ command: "python", args: ["srv.py"] });
    expect(jsonAfterUninst.mcpServers["pi-charset"]).toBeUndefined();

    // 5. Rollback restores the pre-uninstall pi-charset entry without disturbing third-party servers.
    const rolled = runSetup({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, rollback: true });
    expect(rolled.ok).toBe(true);
    expect(readFileSync(codexToml, "utf8")).toContain("[mcp_servers.pi-charset]");
    expect(JSON.parse(readFileSync(agyJson, "utf8")).mcpServers["pi-charset"]).toBeDefined();
  });

  it("refuses to overwrite invalid JSON configs and repairs degraded stale entrypoints via doctor --fix", () => {
    mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });
    const agyJson = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
    writeFileSync(agyJson, "{ broken json", "utf8");

    const bad = runSetup({ clients: ["agy"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(bad.ok).toBe(false);
    expect(bad.results[0].action).toBe("failed");
    expect(readFileSync(agyJson, "utf8")).toBe("{ broken json");

    // Stale entrypoint is reported as degraded and repaired cleanly by repairDegradedRegistrations.
    writeFileSync(
      agyJson,
      JSON.stringify({ mcpServers: { "pi-charset": { command: process.execPath, args: ["/nonexistent/old/pi-charset-mcp.mjs"] } } }),
      "utf8",
    );
    const inspBefore = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "agy")!;
    expect(inspBefore.status).toBe("degraded");

    const repaired = repairDegradedRegistrations({ homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY });
    expect(repaired).toHaveLength(1);
    expect(repaired[0].action).toBe("updated");
    const inspAfter = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "agy")!;
    expect(inspAfter.status).toBe("registered");
  });

  it("parses Codex CLI Windows single-quoted TOML literal paths cleanly and preserves explicit approval mode", () => {
    mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    const codexToml = path.join(fakeHome, ".codex", "config.toml");
    writeFileSync(
      codexToml,
      `[mcp_servers.pi-charset]\ncommand = '${process.execPath}'\nargs = ['${MCP_ENTRY}', "--client", "codex"]\ndefault_tools_approval_mode = 'prompt'\n`,
      "utf8",
    );
    const codex = inspectClients({ homeDir: fakeHome, skipCliProbe: true }).find((c) => c.id === "codex")!;
    expect(codex.status).toBe("registered");
    expect(codex.entrypoint?.command).toBe(process.execPath);
    expect(codex.entrypoint?.args[0]).toBe(MCP_ENTRY);

    // Re-running setup preserves the user's explicit default_tools_approval_mode = 'prompt' without overwriting it.
    const rerun = runSetup({ clients: ["codex"], homeDir: fakeHome, stateDir, mcpEntryPath: MCP_ENTRY, skipSmokeTest: true });
    expect(rerun.ok).toBe(true);
    expect(rerun.results[0].action).toBe("unchanged");
    expect(readFileSync(codexToml, "utf8")).toContain("default_tools_approval_mode = 'prompt'");
  });

  it("exposes `pi-charset doctor --json` with stable machine-readable status and honest protection summary", () => {
    const env = { ...process.env, PI_CHARSET_HOME: fakeHome, PI_CHARSET_DIAGNOSTICS_DIR: path.join(fakeHome, "diag") };
    const doc = spawnSync(process.execPath, [CLI_BIN, "doctor", fakeHome, "--json"], {
      cwd: fakeHome,
      env,
      encoding: "utf8",
      windowsHide: true,
    });
    expect(doc.status).toBe(0);
    const parsed = JSON.parse(doc.stdout);
    expect(parsed.nodeSupported).toBe(true);
    expect(parsed.mcpSmoke.ok).toBe(true);
    expect(parsed.diagnostics.networkUpload).toBe(false);
    expect(Array.isArray(parsed.clients)).toBe(true);
    expect(parsed.protectionSummary).toContain("MCP");
  });
});
