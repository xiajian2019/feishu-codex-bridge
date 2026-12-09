import type { BridgeConfig } from "./types.js";

/** Deliberately exclude memory writes, arbitrary MCP forwarding and credentials. */
const READ_ONLY_TOOLS = ["health", "find", "search", "read", "list", "tree", "grep", "glob"];

type OpenVikingScope = "taskDesk" | "direct";

/**
 * Add a local, optional MCP server only to the selected Bridge-owned Codex
 * process. This does not change the user's Codex home or running tmux panes.
 */
export function buildOpenVikingCodexConfig(
  config: BridgeConfig,
  scope: OpenVikingScope,
  environment: Record<string, string>,
  warn: (message: string) => void = () => undefined,
) {
  // The local pilot launcher enables Task Desk for this process only. It does
  // not alter installed Bridge configuration or enable the Feishu runtime.
  const pilot = scope === "taskDesk" && environment.BRIDGE_OPENVIKING_TASK_DESK === "1";
  const integration = pilot
    ? { taskDesk: true, direct: false, mcpUrl: "http://127.0.0.1:1933/mcp", bearerTokenEnvVar: "BRIDGE_OPENVIKING_API_KEY" }
    : config.codex.openViking;
  if (!integration?.[scope]) return undefined;
  const tokenEnv = integration.bearerTokenEnvVar;
  if (tokenEnv && !environment[tokenEnv]?.trim()) {
    warn(`OpenViking MCP 已跳过：环境变量 ${tokenEnv} 不存在或为空。`);
    return undefined;
  }

  // Codex inherits the Bridge proxy settings. Do not route local MCP traffic
  // through that proxy, while preserving any existing exclusion entries.
  const noProxy = [...new Set(
    [environment.NO_PROXY, environment.no_proxy, "127.0.0.1,localhost,::1"]
      .flatMap((value) => (value ?? "").split(","))
      .map((value) => value.trim())
      .filter(Boolean),
  )].join(",");
  environment.NO_PROXY = noProxy;
  environment.no_proxy = noProxy;

  return {
    mcp_servers: {
      bridge_openviking: {
        url: integration.mcpUrl,
        required: false,
        startup_timeout_sec: 3,
        enabled_tools: READ_ONLY_TOOLS,
        ...(tokenEnv ? { bearer_token_env_var: tokenEnv } : {}),
      },
    },
  };
}
