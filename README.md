# Roblox Studio MCP Server (for Gemini Custom Connected Apps)

TypeScript MCP server (Streamable HTTP transport) paired with a local Roblox Studio plugin (`RobloxStudioMCP.lua`). It also wraps **@chrrxs/robloxstudio-mcp@3.2.1** (Chris's MCP, stdio proxy mode) so one HTTPS endpoint exposes **57 tools** to Gemini Custom Connected Apps:

- **8 built-in `studio_*` tools**: Explorer inspection, rig inspection, `KeyframeSequence`/`CurveAnimation` authoring, multi-angle pose preview PNGs, viewport burst captures, script read/write/patch, Luau execution, and Output log ring buffer.
- **49 `@chrrxs/robloxstudio-mcp` tools**: full editing, playtesting (`solo_playtest`, `multiplayer_playtest`), input simulation, asset search/insert, profiling, and more.

## Requirements

- **Windows 10/11** (viewport PNG capture uses Win32 `PrintWindow` / `CopyFromScreen`)
- **Node.js >= 20**
- **Roblox Studio**
- **Chris MCP (`@chrrxs/robloxstudio-mcp@3.2.1`)** — required for the 49 wrapped editing, playtest, asset, and profiling tools (install its Studio plugin once with `npx -y @chrrxs/robloxstudio-mcp@3.2.1 --auto-install-plugin`). To run without it (8 built-in `studio_*` tools only), set `CHRIS_MCP_ENABLED=0`.
- **Tailscale** (recommended, permanent HTTPS URL) or **Cloudflare Tunnel** (`cloudflared`)

## Setup (CMD)

### 1. Clone and install
```bat
git clone <your-repo-url>
cd <repo-folder>
npm install
npm run build
```

### 2. Create `start.bat` with your own secret token
Copy `start.bat.example` to `start.bat` (already in `.gitignore`):
```bat
copy start.bat.example start.bat
```
Edit `start.bat` and replace `REPLACE_WITH_YOUR_RANDOM_32_CHAR_TOKEN` with a random 32+ character string (letters and numbers, no spaces).

*(You can generate one quickly with: `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.)*

### 3. Start the server
```bat
start.bat
```
You should see:
- `[Bridge] Listening on http://127.0.0.1:44771`
- `[MCP]    Listening on http://127.0.0.1:3000/mcp (auth: enabled)`
- `[Chris MCP] Proxying 49 tools from @chrrxs/robloxstudio-mcp`

### 4. Install the Roblox Studio plugin(s)
Copy the local plugin into your Roblox Plugins folder:
```bat
copy /Y plugin\RobloxStudioMCP.lua "%LOCALAPPDATA%\Roblox\Plugins\RobloxStudioMCP.lua"
```
Restart Roblox Studio and open a place:
1. In the **Plugins** tab, click **MCP Bridge: ON/OFF** (approve the HTTP prompt if shown).
2. In **Window -> Output**, verify:
   `[MCP Bridge] Connected to http://localhost:44771 (<PlaceName>)`
   *(The plugin intentionally uses `localhost` instead of `127.0.0.1` because newer Roblox Studio blocks `HttpService:RequestAsync` to numeric loopback IPs.)*
3. For the wrapped 49 Chris MCP tools, install/enable the `@chrrxs/robloxstudio-mcp` plugin (**MCP Server**, green `M` icon) in Studio as well (running `npx -y @chrrxs/robloxstudio-mcp@3.2.1 --auto-install-plugin` once installs it automatically).

### 5. Expose `/mcp` over HTTPS

#### Option A: Tailscale Funnel (recommended)
```bat
tailscale funnel --bg http://127.0.0.1:3000
```
Your base URL is `https://<your-machine>.<your-tailnet>.ts.net`.

If you already have another app on Funnel port `443`, mount this server on a subpath:
```bat
tailscale funnel --bg --set-path=/roblox http://127.0.0.1:3000
```
*(Or use another Funnel port such as `--https=8443`.)*

Check active funnels anytime with:
```bat
tailscale funnel status
```

#### Option B: Cloudflare Tunnel (quick URL)
```bat
cloudflared tunnel --url http://127.0.0.1:3000
```

### 6. Connect Gemini Custom Connected Apps
Gemini's **Connect to an MCP server** popup does not have a custom `Authorization: Bearer` header box, so append your token right after `/mcp/`:

- **MCP Server URL:**
  - Tailscale root: `https://<your-machine>.<your-tailnet>.ts.net/mcp/<YOUR_TOKEN>`
  - Tailscale `/roblox` subpath: `https://<your-machine>.<your-tailnet>.ts.net/roblox/mcp/<YOUR_TOKEN>`
- **Client ID:** leave blank
- **Client secret:** leave blank

*(Clients that support headers can still use `/mcp` with `Authorization: Bearer <YOUR_TOKEN>` or `X-MCP-Auth: <YOUR_TOKEN>`.)*

> Keep your secret URL private — anyone with it can run Luau inside your open Roblox Studio session.

## Environment Variables

| Variable | Default | Purpose |
|---|---|---|
| `MCP_AUTH_TOKEN` | _(required)_ | Protects `/mcp` (header auth) and `/mcp/<token>` (path auth). Server refuses to start without it. |
| `MCP_PORT` | `3000` | Port for the Streamable HTTP MCP endpoint |
| `MCP_HOST` | `127.0.0.1` | Bind host for `/mcp` |
| `BRIDGE_PORT` | `44771` | Local loopback port polled by `RobloxStudioMCP.lua` |
| `CHRIS_MCP_ENABLED` | `1` | Set to `0` to disable proxying `@chrrxs/robloxstudio-mcp` |
| `CHRIS_MCP_COMMAND` | `npx` (`cmd.exe /c npx` on Windows) | Override command for the proxied MCP server |
| `CHRIS_MCP_ARGS` | `-y @chrrxs/robloxstudio-mcp@3.2.1` | Space-separated args for the proxied MCP server |
| `MCP_SSE_RESPONSE` | `0` | Set to `1` to force SSE responses instead of JSON |
| `MCP_ALLOW_NO_AUTH` | `0` | Set to `1` for local-only testing without a token (never expose over a tunnel) |

## Built-in `studio_*` Tools (8)

1. `studio_inspect` — Explorer tree + serialized Roblox property types (`Vector3`, `CFrame`, `Color3`, `ColorSequence`, `NumberSequence`, `NumberRange`, `EnumItem`, `UDim2`, `BrickColor`, `Rect`).
2. `studio_inspect_rig` — Detects rig type (`R6`/`R15`/`Custom`), lists parts, `Motor6D`/`Bone` joint tree (`C0`/`C1`), and `AnimSaves`.
3. `studio_build_animation` — Builds `KeyframeSequence` or `CurveAnimation` from flat per-joint offsets with automatic parent-child `Pose` hierarchy, intermediate identity poses, markers, and easing.
4. `studio_preview_poses` — Evaluates interpolated poses onto `Motor6D.Transform` in Edit mode, frames the rig across requested angles, captures PNG viewport shots, and restores rig + camera safely.
5. `studio_capture_viewport` — Captures 1–6 viewport PNGs with optional target focus, explicit `camera_cframe`, and `pre_luau` VFX trigger.
6. `studio_scripts` — `read`, `write`, or `patch` scripts via `ScriptEditorService:UpdateSourceAsync()` (with `.Source` fallback), syntax validation via `loadstring`, and Undo recording.
7. `studio_run_luau` — Executes arbitrary Luau with `print`/`warn` capture, JSON-safe return serialization, and Undo recording.
8. `studio_output` — Reads, filters, or clears the 200-entry `LogService.MessageOut` ring buffer.

## Development & Tests

```bat
npm run typecheck
npm run build
npm test
```
