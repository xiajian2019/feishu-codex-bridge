import { describe, expect, it } from "bun:test";

import { parseConfig } from "../src/config.js";
import { buildOpenVikingCodexConfig } from "../src/openviking-codex.js";

const base = {
  execution: { mode: "feishu-sqlite-codex" },
  lark: { profile: "test", tasklistGuid: "list", projectFieldGuid: "project", modeFieldGuid: "mode" },
  codex: { cliPath: "/tmp/codex" },
};

function config(openViking?: Record<string, unknown>) {
  return parseConfig({
    ...base,
    codex: { ...base.codex, ...(openViking ? { openViking } : {}) },
  }, { checkRepositories: false });
}

describe("OpenViking integration", () => {
  it("is absent by default and independently scoped to explicitly enabled runtimes", () => {
    const env: Record<string, string> = {};
    expect(buildOpenVikingCodexConfig(config(), "taskDesk", env)).toBeUndefined();
    const enabled = config({ taskDesk: true });
    expect(buildOpenVikingCodexConfig(enabled, "direct", env)).toBeUndefined();
    expect(buildOpenVikingCodexConfig(enabled, "taskDesk", env)).toMatchObject({
      mcp_servers: { bridge_openviking: { url: "http://127.0.0.1:1933/mcp", required: false } },
    });
    expect(buildOpenVikingCodexConfig(config({ direct: true }), "direct", {})).toBeDefined();
  });

  it("allows the local pilot launcher to opt in Task Desk without enabling Direct", () => {
    const env = { BRIDGE_OPENVIKING_TASK_DESK: "1", BRIDGE_OPENVIKING_API_KEY: "pilot-secret" };
    const taskDesk = buildOpenVikingCodexConfig(config(), "taskDesk", env);
    expect(taskDesk?.mcp_servers.bridge_openviking).toMatchObject({
      url: "http://127.0.0.1:1933/mcp", bearer_token_env_var: "BRIDGE_OPENVIKING_API_KEY",
    });
    expect(buildOpenVikingCodexConfig(config(), "direct", env)).toBeUndefined();
    expect(JSON.stringify(taskDesk)).not.toContain("pilot-secret");
  });

  it("only accepts a local MCP URL without URL credentials or queries", () => {
    for (const mcpUrl of [
      "http://example.com/mcp", "http://127.0.0.1:1933/other", "http://user:pass@127.0.0.1:1933/mcp",
      "http://127.0.0.1:1933/mcp?token=secret", "https://127.0.0.1:1933/mcp", "not-a-url",
    ]) {
      expect(() => config({ taskDesk: true, mcpUrl })).toThrow(/mcpUrl/);
    }
    expect(config({ mcpUrl: "http://[::1]:1933/mcp" }).codex.openViking?.mcpUrl)
      .toBe("http://[::1]:1933/mcp");
  });

  it("does not expose write or credential tools and preserves existing proxy exclusions", () => {
    const env = { NO_PROXY: "example.com", no_proxy: "internal.example" };
    const result = buildOpenVikingCodexConfig(config({ taskDesk: true }), "taskDesk", env)!;
    const tools = result.mcp_servers.bridge_openviking.enabled_tools;
    expect(tools).toContain("find");
    expect(tools).toContain("read");
    expect(tools).not.toContain("write");
    expect(tools).not.toContain("remember");
    expect(tools).not.toContain("privacy_resolve");
    expect(env.NO_PROXY).toBe("example.com,internal.example,127.0.0.1,localhost,::1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it("skips a configured credential that is missing, and never puts its value in SDK config", () => {
    const warnings: string[] = [];
    const withToken = config({ taskDesk: true, bearerTokenEnvVar: "OPENVIKING_API_KEY" });
    const env: Record<string, string> = {};
    expect(buildOpenVikingCodexConfig(withToken, "taskDesk", env, (message) => warnings.push(message)))
      .toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(env.NO_PROXY).toBeUndefined();
    env.OPENVIKING_API_KEY = "a-private-test-value";
    const result = buildOpenVikingCodexConfig(withToken, "taskDesk", env)!;
    expect(result.mcp_servers.bridge_openviking.bearer_token_env_var).toBe("OPENVIKING_API_KEY");
    expect(JSON.stringify(result)).not.toContain("a-private-test-value");
    expect(() => config({ bearerTokenEnvVar: "FEISHU_APP_SECRET" })).toThrow(/bearerTokenEnvVar/);
  });
});
