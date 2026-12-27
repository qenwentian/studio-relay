import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { BridgeServer } from "./bridge.js";
import { captureStudioViewport } from "./capture.js";
import type { ChrisMcpProxy } from "./chris-proxy.js";
import type { CaptureOptions, CapturedViewport } from "./types.js";

const vec3Schema = z.tuple([z.number(), z.number(), z.number()]);

const cameraAngleSchema = z.enum([
  "front_34",
  "front",
  "side_right",
  "side_left",
  "back_34",
  "top",
]);

const poseSpecSchema = z.object({
  pos: vec3Schema.optional(),
  rot_deg: vec3Schema.optional(),
  euler_order: z.enum(["XYZ", "YXZ"]).optional(),
  easing_style: z.string().optional(),
  easing_dir: z.enum(["In", "Out", "InOut"]).optional(),
  weight: z.number().min(0).max(1).optional(),
});

const keyframeSchema = z
  .object({
    time: z.number().min(0).optional(),
    frame: z.number().int().min(0).optional(),
    name: z.string().optional(),
    markers: z
      .array(
        z.object({
          name: z.string().min(1),
          value: z.string().optional(),
        }),
      )
      .optional(),
    poses: z.record(z.string(), poseSpecSchema),
  })
  .refine((kf) => kf.time !== undefined || kf.frame !== undefined, {
    message: "Each keyframe must specify either 'time' (seconds) or 'frame' (integer)",
  });

export interface McpFactoryOptions {
  bridge: BridgeServer;
  chrisProxy?: ChrisMcpProxy;
  capture?: (options?: CaptureOptions) => Promise<CapturedViewport>;
  authToken?: string;
  enableJsonResponse?: boolean;
}

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: "image/png" };

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type ViewportSize = [number, number] | undefined;

function describeShot(shot: CapturedViewport): string {
  const area = shot.cropped ? "viewport" : "full window (viewport not isolated)";
  return `${shot.width}x${shot.height} ${area}, ${shot.method}`;
}

export function createStudioMcpServer(options: McpFactoryOptions): McpServer {
  const { bridge } = options;
  const rawCapture = options.capture ?? captureStudioViewport;
  const captureFn = (viewportSize: ViewportSize) =>
    rawCapture({
      maxWidth: 1280,
      viewportSize,
      titleHint: bridge.getStatus().placeName,
    });

  const server = new McpServer({
    name: "roblox-studio-mcp",
    version: "1.0.0",
  });

  server.registerTool(
    "studio_inspect",
    {
      description:
        "Inspect the Roblox Studio Explorer tree and serialized properties at a given path.",
      inputSchema: {
        path: z.string().default("game"),
        depth: z.number().int().min(0).max(10).default(2),
        include_selection: z.boolean().default(false),
        include_properties: z.boolean().default(false),
        property_filter: z.array(z.string()).optional(),
        max_children: z.number().int().min(1).max(500).default(100),
      },
    },
    async (args) => {
      try {
        const data = await bridge.sendCommand("inspect", args);
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "studio_inspect_rig",
    {
      description:
        "Inspect a character/model rig's type (R6/R15/Custom), parts, Motor6D/Bone joint tree, and existing AnimSaves.",
      inputSchema: {
        rig_path: z.string().default("SELECTION"),
      },
    },
    async (args) => {
      try {
        const data = await bridge.sendCommand("inspect_rig", args);
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "studio_build_animation",
    {
      description:
        "Author a KeyframeSequence or CurveAnimation for an R6/R15/Custom rig and save it into <rig>.AnimSaves.",
      inputSchema: {
        rig_path: z.string().min(1),
        name: z.string().min(1),
        format: z.enum(["KeyframeSequence", "CurveAnimation"]).default("KeyframeSequence"),
        fps: z.number().positive().max(240).default(60),
        loop: z.boolean().default(false),
        priority: z
          .enum(["Core", "Idle", "Movement", "Action", "Action2", "Action3", "Action4"])
          .default("Action"),
        keyframes: z.array(keyframeSchema).min(1),
      },
    },
    async (args) => {
      try {
        const normalizedKeyframes = args.keyframes.map((kf) => ({
          ...kf,
          time: kf.time !== undefined ? kf.time : (kf.frame as number) / args.fps,
        }));
        const data = await bridge.sendCommand(
          "build_animation",
          {
            ...args,
            keyframes: normalizedKeyframes,
          },
          30_000,
        );
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "studio_preview_poses",
    {
      description:
        "Temporarily apply poses from a KeyframeSequence at specific timestamps and capture Roblox Studio viewport PNGs across camera angles.",
      inputSchema: {
        rig_path: z.string().min(1),
        anim_path: z.string().min(1),
        times: z.array(z.number().min(0)).min(1).max(6),
        camera_angles: z.array(cameraAngleSchema).min(1).optional(),
        camera_distance: z.number().positive().optional(),
      },
    },
    async (args) => bridge.visualLock.run(async () => {
      const angles = Array.from(new Set(args.camera_angles ?? ["front_34"]));
      let sessionId: string | undefined;

      try {
        const prep = (await bridge.sendCommand(
          "preview_prepare",
          {
            rig_path: args.rig_path,
            anim_path: args.anim_path,
            camera_distance: args.camera_distance,
          },
          20_000,
        )) as { session_id: string; duration?: number; rig_name?: string };

        sessionId = prep.session_id;
        const content: ToolContent[] = [];

        for (const t of args.times) {
          for (const angle of angles) {
            const applied = (await bridge.sendCommand(
              "preview_pose_apply",
              {
                session_id: sessionId,
                time: t,
                angle,
                camera_distance: args.camera_distance,
              },
              15_000,
            )) as { viewport_size?: [number, number] };

            const shot = await captureFn(applied?.viewport_size);
            content.push({
              type: "text",
              text: `Pose t=${t.toFixed(3)}s | angle=${angle} | ${describeShot(shot)}`,
            });
            content.push({
              type: "image",
              data: shot.base64,
              mimeType: shot.mimeType,
            });
          }
        }

        return { content };
      } catch (err) {
        return errorResult(err);
      } finally {
        if (sessionId) {
          await bridge
            .sendCommand("preview_restore", { session_id: sessionId }, 10_000)
            .catch(() => {});
        }
      }
    }),
  );

  server.registerTool(
    "studio_capture_viewport",
    {
      description:
        "Capture one or more Roblox Studio viewport PNGs, optionally focusing a target, setting camera CFrame, or running a pre-capture Luau VFX trigger.",
      inputSchema: {
        target_path: z.string().optional(),
        camera_cframe: z
          .object({
            pos: vec3Schema,
            look_at: vec3Schema,
          })
          .optional(),
        burst_count: z.number().int().min(1).max(6).default(1),
        burst_interval_ms: z.number().int().min(0).max(5000).default(150),
        pre_luau: z.string().optional(),
      },
    },
    async (args) => bridge.visualLock.run(async () => {
      let sessionId: string | undefined;
      let viewportSize: ViewportSize;
      const needsPrepare = Boolean(args.target_path || args.camera_cframe || args.pre_luau);

      try {
        if (!needsPrepare) {
          const info = (await bridge.sendCommand("viewport_info", {}, 10_000)) as {
            viewport_size?: [number, number];
          };
          viewportSize = info?.viewport_size;
        } else {
          const prep = (await bridge.sendCommand(
            "viewport_prepare",
            {
              target_path: args.target_path,
              camera_cframe: args.camera_cframe,
              pre_luau: args.pre_luau,
            },
            20_000,
          )) as { session_id?: string; viewport_size?: [number, number] };
          sessionId = prep.session_id;
          viewportSize = prep.viewport_size;
        }

        const content: ToolContent[] = [];
        for (let i = 0; i < args.burst_count; i++) {
          if (i > 0 && args.burst_interval_ms > 0) {
            await sleep(args.burst_interval_ms);
          }
          const shot = await captureFn(viewportSize);
          content.push({
            type: "text",
            text: `Capture ${i + 1}/${args.burst_count} | ${describeShot(shot)}`,
          });
          content.push({
            type: "image",
            data: shot.base64,
            mimeType: shot.mimeType,
          });
        }

        return { content };
      } catch (err) {
        return errorResult(err);
      } finally {
        if (sessionId) {
          await bridge
            .sendCommand("viewport_restore", { session_id: sessionId }, 10_000)
            .catch(() => {});
        }
      }
    }),
  );

  server.registerTool(
    "studio_scripts",
    {
      description:
        "Read, write, or patch Script, LocalScript, and ModuleScript instances in Roblox Studio with syntax validation and Undo history.",
      inputSchema: {
        action: z.enum(["read", "write", "patch"]),
        operations: z
          .array(
            z.object({
              path: z.string().min(1),
              class_name: z.enum(["Script", "LocalScript", "ModuleScript"]).optional(),
              source: z.string().optional(),
              replacements: z
                .array(
                  z.object({
                    old_text: z.string(),
                    new_text: z.string(),
                  }),
                )
                .optional(),
            }),
          )
          .min(1),
      },
    },
    async (args) => {
      try {
        const data = await bridge.sendCommand("scripts", args, 30_000);
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    "studio_run_luau",
    {
      description:
        "Compile and execute arbitrary Luau code inside Roblox Studio wrapped in ChangeHistoryService Undo recording, returning print/warn output and return value.",
      inputSchema: {
        code: z.string().min(1),
        recording_name: z.string().min(1).default("AI Luau Execution"),
        timeout_ms: z.number().int().min(100).max(60_000).default(10_000),
      },
    },
    async (args) => bridge.visualLock.run(async () => {
      try {
        const data = await bridge.sendCommand("run_luau", args, args.timeout_ms + 5_000);
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }),
  );

  server.registerTool(
    "studio_output",
    {
      description:
        "Fetch recent buffered entries from Roblox Studio LogService.MessageOut with optional level filter and clear.",
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(50),
        level_filter: z.enum(["all", "error", "warning"]).default("all"),
        clear: z.boolean().default(false),
      },
    },
    async (args) => {
      try {
        const data = await bridge.sendCommand("output", args, 10_000);
        return jsonResult(data);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return server;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function checkAuth(req: http.IncomingMessage, expectedToken?: string): boolean {
  if (!expectedToken) {
    return true;
  }
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (constantTimeEquals(token, expectedToken)) {
      return true;
    }
  }
  const customHeader = req.headers["x-mcp-auth"];
  if (typeof customHeader === "string" && constantTimeEquals(customHeader.trim(), expectedToken)) {
    return true;
  }
  return false;
}

async function readJsonBody(req: http.IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return undefined;
  }
  return JSON.parse(raw);
}

async function createCompositeServer(options: McpFactoryOptions): Promise<{
  server: Server;
  close: () => Promise<void>;
}> {
  const localMcp = createStudioMcpServer(options);
  const [localClientTransport, localServerTransport] = InMemoryTransport.createLinkedPair();
  const localClient = new Client({ name: "local-tools-client", version: "1.0.0" });
  await localMcp.connect(localServerTransport);
  await localClient.connect(localClientTransport);

  const localToolsList = (await localClient.listTools()).tools;
  const localToolNames = new Set(localToolsList.map((t) => t.name));

  const server = new Server(
    { name: "roblox-studio-mcp", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: Tool[] = [...localToolsList];
    if (options.chrisProxy?.isEnabled()) {
      try {
        const upstreamTools = await options.chrisProxy.listTools();
        for (const tool of upstreamTools) {
          if (!localToolNames.has(tool.name)) {
            tools.push(tool);
          }
        }
      } catch (err) {
        console.error(
          "[chris-mcp] Failed to list upstream tools:",
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    if (localToolNames.has(name)) {
      return await localClient.callTool({ name, arguments: args ?? {} });
    }
    if (options.chrisProxy?.isEnabled()) {
      try {
        return await options.chrisProxy.callTool(name, args);
      } catch (err) {
        return errorResult(err);
      }
    }
    return errorResult(new Error(`Unknown tool: ${name}`));
  });

  const close = async () => {
    await localClient.close().catch(() => {});
    await localMcp.close().catch(() => {});
    await server.close().catch(() => {});
  };

  return { server, close };
}

export function createMcpHttpServer(options: McpFactoryOptions): http.Server {
  const { bridge, chrisProxy, authToken, enableJsonResponse = true } = options;

  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);

    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Authorization, X-MCP-Auth, Mcp-Session-Id",
    );

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (url.pathname === "/health" && req.method === "GET") {
      const body = JSON.stringify(
        checkAuth(req, authToken)
          ? {
              ok: true,
              studio: bridge.getStatus(),
              chris_mcp: {
                enabled: Boolean(chrisProxy?.isEnabled()),
                connected: Boolean(chrisProxy?.isConnected()),
              },
            }
          : { ok: true },
      );
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(body);
      return;
    }

    const isExactMcp = url.pathname === "/mcp";
    const pathToken = url.pathname.startsWith("/mcp/") ? url.pathname.slice(5) : undefined;
    const isPathMcp = Boolean(pathToken && !pathToken.includes("/"));

    if (!isExactMcp && !isPathMcp) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found. Use POST /mcp for MCP Streamable HTTP." }));
      return;
    }

    const pathAuthorized =
      Boolean(authToken && isPathMcp && pathToken && constantTimeEquals(pathToken, authToken));

    if (!pathAuthorized && !checkAuth(req, authToken)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse,
    });
    let closeComposite: (() => Promise<void>) | null = null;
    let responseClosed = false;

    res.once("close", () => {
      responseClosed = true;
      void transport.close().catch(() => {});
      if (closeComposite) {
        void closeComposite();
      }
    });

    try {
      const parsedBody = req.method === "POST" ? await readJsonBody(req) : undefined;
      const composite = await createCompositeServer(options);
      if (responseClosed) {
        await composite.close();
        return;
      }
      closeComposite = composite.close;
      await composite.server.connect(transport);
      await transport.handleRequest(req, res, parsedBody);
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : String(err);
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32603, message },
            id: null,
          }),
        );
      }
    }
  });
}
