import { BridgeServer } from "./bridge.js";
import { ChrisMcpProxy } from "./chris-proxy.js";
import { createMcpHttpServer } from "./mcp.js";

const BRIDGE_HOST = process.env.BRIDGE_HOST ?? "127.0.0.1";
const BRIDGE_PORT = Number(process.env.BRIDGE_PORT ?? 44771);
const MCP_HOST = process.env.MCP_HOST ?? "127.0.0.1";
const MCP_PORT = Number(process.env.MCP_PORT ?? 3000);
const MCP_AUTH_TOKEN = process.env.MCP_AUTH_TOKEN || undefined;
const MCP_SSE_RESPONSE = process.env.MCP_SSE_RESPONSE === "1";
const MCP_ALLOW_NO_AUTH = process.env.MCP_ALLOW_NO_AUTH === "1";
const CHRIS_MCP_ENABLED = process.env.CHRIS_MCP_ENABLED !== "0";
const CHRIS_MCP_COMMAND = process.env.CHRIS_MCP_COMMAND || undefined;
const CHRIS_MCP_ARGS = process.env.CHRIS_MCP_ARGS
  ? process.env.CHRIS_MCP_ARGS.split(/\s+/).filter(Boolean)
  : undefined;

async function main(): Promise<void> {
  if (!MCP_AUTH_TOKEN && !MCP_ALLOW_NO_AUTH) {
    console.error(
      "Refusing to start: MCP_AUTH_TOKEN is not set. /mcp can run arbitrary Luau in Studio, so it must be protected.\n" +
        "Set MCP_AUTH_TOKEN to a long random secret, or set MCP_ALLOW_NO_AUTH=1 for local-only testing.",
    );
    process.exit(1);
  }

  const bridge = new BridgeServer({
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    pollTimeoutMs: 20_000,
    heartbeatTimeoutMs: 10_000,
  });

  await bridge.start();
  const bridgeAddr = bridge.getAddress();

  const chrisProxy = new ChrisMcpProxy({
    enabled: CHRIS_MCP_ENABLED,
    command: CHRIS_MCP_COMMAND,
    args: CHRIS_MCP_ARGS,
  });

  if (chrisProxy.isEnabled()) {
    chrisProxy
      .listTools()
      .then((tools) => {
        console.log(`[Chris MCP] Proxying ${tools.length} tools from @chrrxs/robloxstudio-mcp`);
      })
      .catch((err) => {
        console.error(
          `[Chris MCP] Initial connect failed (will retry on request): ${err instanceof Error ? err.message : String(err)}`,
        );
      });
  }

  const mcpHttpServer = createMcpHttpServer({
    bridge,
    chrisProxy,
    authToken: MCP_AUTH_TOKEN,
    enableJsonResponse: !MCP_SSE_RESPONSE,
  });

  await new Promise<void>((resolve, reject) => {
    mcpHttpServer.once("error", reject);
    mcpHttpServer.listen(MCP_PORT, MCP_HOST, () => resolve());
  });

  console.log(
    `[Bridge] Listening on http://${bridgeAddr.host}:${bridgeAddr.port} (/poll, /result, /heartbeat, /status)`,
  );
  console.log(
    `[MCP]    Listening on http://${MCP_HOST}:${MCP_PORT}/mcp (auth: ${MCP_AUTH_TOKEN ? "enabled" : "DISABLED - do not expose through a tunnel"})`,
  );

  const shutdown = async () => {
    console.log("\nShutting down...");
    await new Promise<void>((resolve) => mcpHttpServer.close(() => resolve()));
    await chrisProxy.close();
    await bridge.stop();
    process.exit(0);
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
