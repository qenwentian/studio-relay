import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { BridgeServer, STUDIO_NOT_CONNECTED_ERROR } from "../src/bridge.js";
import { createMcpHttpServer } from "../src/mcp.js";
import type { CaptureOptions } from "../src/types.js";

const AUTH_TOKEN = "test-secret-token";
const ONE_PIXEL_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function runTests() {
  const bridge = new BridgeServer({
    host: "127.0.0.1",
    port: 0,
    pollTimeoutMs: 500,
    heartbeatTimeoutMs: 5000,
  });
  await bridge.start();
  const bridgeAddr = bridge.getAddress();
  const bridgeUrl = `http://127.0.0.1:${bridgeAddr.port}`;

  const receivedOps: Array<{ op: string; payload: Record<string, unknown> }> = [];
  const captureCalls: CaptureOptions[] = [];
  let mockRunning = true;

  const mcpHttpServer = createMcpHttpServer({
    bridge,
    authToken: AUTH_TOKEN,
    enableJsonResponse: true,
    capture: async (opts = {}) => {
      captureCalls.push(opts);
      await new Promise((r) => setTimeout(r, 5));
      return {
        base64: ONE_PIXEL_PNG_B64,
        mimeType: "image/png",
        width: 1,
        height: 1,
        method: "print_window",
        cropped: true,
      };
    },
  });

  await new Promise<void>((resolve) => mcpHttpServer.listen(0, "127.0.0.1", () => resolve()));
  const mcpAddr = mcpHttpServer.address();
  assert(mcpAddr && typeof mcpAddr === "object");
  const mcpUrl = new URL(`http://127.0.0.1:${mcpAddr.port}/mcp`);

  try {
    const unauthRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(unauthRes.status, 401, "Missing auth token must return 401");

    const badPathRes = await fetch(`http://127.0.0.1:${mcpAddr.port}/mcp/wrong-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(badPathRes.status, 401, "Wrong path token must return 401");

    const pathTokenClient = new Client({ name: "path-token-client", version: "1.0.0" });
    const pathTokenTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${mcpAddr.port}/mcp/${AUTH_TOKEN}`),
    );
    await pathTokenClient.connect(pathTokenTransport);
    const pathTools = await pathTokenClient.listTools();
    assert.equal(pathTools.tools.length, 8, "Path token auth must grant access to all 8 tools");
    await pathTokenTransport.close();

    const fakeProxy = {
      isEnabled: () => true,
      isConnected: () => true,
      listTools: async () => [
        { name: "mock_chris_tool", description: "upstream", inputSchema: { type: "object" as const } },
        { name: "studio_inspect", description: "shadowed", inputSchema: { type: "object" as const } },
      ],
      callTool: async (name: string, args: Record<string, unknown> | undefined) => ({
        content: [{ type: "text" as const, text: `upstream:${name}:${JSON.stringify(args ?? {})}` }],
      }),
    };
    const proxyServer = createMcpHttpServer({
      bridge,
      chrisProxy: fakeProxy as unknown as import("../src/chris-proxy.js").ChrisMcpProxy,
      authToken: AUTH_TOKEN,
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", () => resolve()));
    const proxyAddr = proxyServer.address();
    assert(proxyAddr && typeof proxyAddr === "object");
    try {
      const pClient = new Client({ name: "proxy-test", version: "1.0.0" });
      const pTransport = new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${proxyAddr.port}/mcp/${AUTH_TOKEN}`),
      );
      await pClient.connect(pTransport);
      const pList = await pClient.listTools();
      assert.equal(pList.tools.length, 9, "Should expose 8 local + 1 non-colliding upstream tool");
      const callRes = await pClient.callTool({ name: "mock_chris_tool", arguments: { a: 1 } });
      const text = (callRes.content as Array<{ text?: string }>)[0]?.text;
      assert.equal(text, 'upstream:mock_chris_tool:{"a":1}');
      await pTransport.close();
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    }

    const client = new Client({ name: "smoke-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(mcpUrl, {
      requestInit: {
        headers: {
          Authorization: `Bearer ${AUTH_TOKEN}`,
        },
      },
    });
    await client.connect(transport);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "studio_build_animation",
      "studio_capture_viewport",
      "studio_inspect",
      "studio_inspect_rig",
      "studio_output",
      "studio_preview_poses",
      "studio_run_luau",
      "studio_scripts",
    ]);

    const disconnectedCall = await client.callTool({
      name: "studio_inspect",
      arguments: { path: "game" },
    });
    assert.equal(disconnectedCall.isError, true);
    const firstText = (disconnectedCall.content as Array<{ type: string; text?: string }>)[0]?.text;
    assert.equal(firstText, STUDIO_NOT_CONNECTED_ERROR);

    const hbRes = await fetch(`${bridgeUrl}/heartbeat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ placeName: "TestPlace", placeId: 12345 }),
    });
    assert.equal(hbRes.status, 200);

    const pollLoop = (async () => {
      while (mockRunning) {
        const res = await fetch(`${bridgeUrl}/poll?placeName=TestPlace&placeId=12345`);
        if (res.status === 204) {
          continue;
        }
        if (res.status !== 200) {
          break;
        }
        const cmd = (await res.json()) as {
          id: string;
          op: string;
          payload: Record<string, unknown>;
        };
        receivedOps.push({ op: cmd.op, payload: cmd.payload });

        let data: unknown = { ok: true };
        if (cmd.op === "inspect") {
          data = { tree: { name: "game", className: "DataModel", path: "game", childCount: 1 } };
        } else if (cmd.op === "inspect_rig") {
          data = { name: "Dummy", rig_type: "R15", motor6ds: [], bones: [], anim_saves: [] };
        } else if (cmd.op === "build_animation") {
          data = {
            anim_path: "game.Workspace.Dummy.AnimSaves.Slash",
            preview_asset_id: "mock://1",
            duration: 0.5,
            keyframe_count: 2,
            marker_count: 1,
          };
        } else if (cmd.op === "preview_prepare") {
          data = { session_id: "sess-1", rig_name: "Dummy", duration: 0.5 };
        } else if (cmd.op === "preview_pose_apply") {
          await new Promise((r) => setTimeout(r, 5));
          data = { ok: true, applied_joints: 2, viewport_size: [800, 600] };
        } else if (cmd.op === "viewport_prepare") {
          data = { session_id: "vp-1", viewport_size: [800, 600] };
        } else if (cmd.op === "viewport_info") {
          data = { viewport_size: [640, 480] };
        } else if (cmd.op === "scripts") {
          data = { action: cmd.payload.action, results: [{ path: "game.ServerScriptService.Test", ok: true }] };
        } else if (cmd.op === "run_luau") {
          data = { ok: true, return_value: 42, logs: [{ level: "output", message: "hi" }] };
        } else if (cmd.op === "output") {
          data = { count: 1, total_buffered: 1, cleared: false, entries: [{ level: "error", message: "boom" }] };
        }

        await fetch(`${bridgeUrl}/result`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: cmd.id, ok: true, data }),
        });
      }
    })();

    const inspectRes = await client.callTool({
      name: "studio_inspect",
      arguments: { path: "game", depth: 1, include_selection: true, include_properties: true },
    });
    assert(!inspectRes.isError);

    const rigRes = await client.callTool({
      name: "studio_inspect_rig",
      arguments: { rig_path: "SELECTION" },
    });
    assert(!rigRes.isError);

    const buildRes = await client.callTool({
      name: "studio_build_animation",
      arguments: {
        rig_path: "game.Workspace.Dummy",
        name: "Slash",
        fps: 60,
        loop: false,
        priority: "Action",
        keyframes: [
          { frame: 0, poses: { RightUpperArm: { rot_deg: [0, 0, 0] } } },
          {
            frame: 30,
            markers: [{ name: "Hit", value: "1" }],
            poses: { RightUpperArm: { rot_deg: [-90, 0, 0], easing_style: "CubicV2", easing_dir: "Out" } },
          },
        ],
      },
    });
    assert(!buildRes.isError);
    const buildPayload = receivedOps.find((o) => o.op === "build_animation")?.payload as {
      keyframes: Array<{ time: number }>;
    };
    assert.equal(buildPayload.keyframes[1].time, 0.5, "frame 30 @ 60fps should convert to 0.5s");

    const previewRes = await client.callTool({
      name: "studio_preview_poses",
      arguments: {
        rig_path: "game.Workspace.Dummy",
        anim_path: "game.Workspace.Dummy.AnimSaves.Slash",
        times: [0, 0.5],
        camera_angles: ["front_34", "side_right"],
      },
    });
    assert(!previewRes.isError);
    const previewImages = (previewRes.content as Array<{ type: string; mimeType?: string }>).filter(
      (c) => c.type === "image",
    );
    assert.equal(previewImages.length, 4, "2 times x 2 angles must return 4 PNG image blocks");
    assert.equal(previewImages[0].mimeType, "image/png");
    assert(receivedOps.some((o) => o.op === "preview_restore"), "Must restore rig and camera after preview");
    assert.deepEqual(captureCalls[0].viewportSize, [800, 600], "Viewport size from Studio must reach capture");
    assert.equal(captureCalls[0].titleHint, "TestPlace", "Place name must be used to pick the Studio window");

    const vpRes = await client.callTool({
      name: "studio_capture_viewport",
      arguments: {
        target_path: "game.Workspace.Dummy",
        burst_count: 2,
        burst_interval_ms: 10,
        pre_luau: "print('vfx')",
      },
    });
    assert(!vpRes.isError);
    const vpImages = (vpRes.content as Array<{ type: string }>).filter((c) => c.type === "image");
    assert.equal(vpImages.length, 2);
    assert(receivedOps.some((o) => o.op === "viewport_restore"), "Must restore camera after capture");

    const plainShotStart = captureCalls.length;
    const plainRes = await client.callTool({ name: "studio_capture_viewport", arguments: {} });
    assert(!plainRes.isError);
    assert.deepEqual(captureCalls[plainShotStart].viewportSize, [640, 480], "Plain capture must query viewport_info");

    receivedOps.length = 0;
    const [concPreview, concCapture, concLuau] = await Promise.all([
      client.callTool({
        name: "studio_preview_poses",
        arguments: {
          rig_path: "game.Workspace.Dummy",
          anim_path: "game.Workspace.Dummy.AnimSaves.Slash",
          times: [0, 0.25, 0.5],
          camera_angles: ["front", "top"],
        },
      }),
      client.callTool({
        name: "studio_capture_viewport",
        arguments: { target_path: "game.Workspace.Dummy" },
      }),
      client.callTool({ name: "studio_run_luau", arguments: { code: "return 1" } }),
    ]);
    assert(!concPreview.isError && !concCapture.isError && !concLuau.isError);
    const opsSeq = receivedOps.map((o) => o.op);
    const pStart = opsSeq.indexOf("preview_prepare");
    const pEnd = opsSeq.indexOf("preview_restore");
    assert(pStart !== -1 && pEnd > pStart);
    for (const op of opsSeq.slice(pStart + 1, pEnd)) {
      assert.equal(op, "preview_pose_apply", `Visual tools must not interleave, saw '${op}' inside preview`);
    }
    const vStart = opsSeq.indexOf("viewport_prepare");
    const vEnd = opsSeq.indexOf("viewport_restore");
    assert(vStart !== -1 && vEnd > vStart);
    assert.deepEqual(opsSeq.slice(vStart + 1, vEnd), [], "Nothing may run between viewport prepare and restore");

    const scriptRes = await client.callTool({
      name: "studio_scripts",
      arguments: {
        action: "write",
        operations: [{ path: "game.ServerScriptService.Test", class_name: "Script", source: "print('ok')" }],
      },
    });
    assert(!scriptRes.isError);

    const luauRes = await client.callTool({
      name: "studio_run_luau",
      arguments: { code: "print('hi') return 42", recording_name: "Test" },
    });
    assert(!luauRes.isError);

    const outRes = await client.callTool({
      name: "studio_output",
      arguments: { limit: 10, level_filter: "error", clear: true },
    });
    assert(!outRes.isError);

    const publicHealth = (await (await fetch(`http://127.0.0.1:${mcpAddr.port}/health`)).json()) as Record<string, unknown>;
    assert.deepEqual(publicHealth, { ok: true }, "Unauthenticated /health must not reveal Studio state");

    const healthRes = await fetch(`http://127.0.0.1:${mcpAddr.port}/health`, {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` },
    });
    const healthJson = (await healthRes.json()) as { ok: boolean; studio: { connected: boolean; placeName: string } };
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.studio.connected, true);
    assert.equal(healthJson.studio.placeName, "TestPlace");

    mockRunning = false;
    await pollLoop;
    await transport.close();
    console.log("ALL SMOKE TESTS PASSED (" + receivedOps.length + " bridge ops verified)");
  } finally {
    mockRunning = false;
    await new Promise<void>((resolve) => mcpHttpServer.close(() => resolve()));
    await bridge.stop();
  }
}

runTests().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});
