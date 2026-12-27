import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

export interface ChrisProxyOptions {
  command?: string;
  args?: string[];
  enabled?: boolean;
}

const DEFAULT_ARGS = ["-y", "@chrrxs/robloxstudio-mcp@3.2.1"];

export class ChrisMcpProxy {
  private readonly command: string;
  private readonly args: string[];
  private readonly enabled: boolean;

  private client: Client | null = null;
  private transport: StdioClientTransport | null = null;
  private connecting: Promise<Client> | null = null;
  private cachedTools: Tool[] | null = null;
  private closed = false;

  constructor(options: ChrisProxyOptions = {}) {
    this.enabled = options.enabled ?? true;
    if (options.command) {
      this.command = options.command;
      this.args = options.args ?? [];
    } else if (process.platform === "win32") {
      this.command = "cmd.exe";
      this.args = ["/c", "npx", ...(options.args ?? DEFAULT_ARGS)];
    } else {
      this.command = "npx";
      this.args = options.args ?? DEFAULT_ARGS;
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isConnected(): boolean {
    return this.client !== null;
  }

  async ensureConnected(): Promise<Client> {
    if (!this.enabled) {
      throw new Error("Chris robloxstudio-mcp proxy is disabled");
    }
    if (this.closed) {
      throw new Error("Chris robloxstudio-mcp proxy is closed");
    }
    if (this.client) {
      return this.client;
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = (async () => {
      const transport = new StdioClientTransport({
        command: this.command,
        args: this.args,
        stderr: "pipe",
      });
      const client = new Client({
        name: "roblox-studio-mcp-wrapper",
        version: "1.0.0",
      });

      transport.stderr?.on("data", (chunk) => {
        const line = chunk.toString("utf8").trim();
        if (line) {
          console.error(`[chris-mcp] ${line}`);
        }
      });

      client.onclose = () => {
        if (this.transport === transport) {
          this.client = null;
          this.transport = null;
          this.cachedTools = null;
        }
      };

      await client.connect(transport);
      if (this.closed) {
        await transport.close().catch(() => {});
        throw new Error("Chris robloxstudio-mcp proxy closed while connecting");
      }
      this.transport = transport;
      this.client = client;
      return client;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  async listTools(): Promise<Tool[]> {
    if (!this.enabled) {
      return [];
    }
    if (this.cachedTools) {
      return this.cachedTools;
    }
    const client = await this.ensureConnected();
    const res = await client.listTools();
    this.cachedTools = res.tools;
    return res.tools;
  }

  async callTool(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult> {
    const client = await this.ensureConnected();
    return (await client.callTool({
      name,
      arguments: args ?? {},
    })) as CallToolResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.cachedTools = null;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    if (transport) {
      await transport.close().catch(() => {});
    }
  }
}
