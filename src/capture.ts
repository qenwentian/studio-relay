import { execFile } from "node:child_process";
import type { CaptureOptions, CapturedViewport } from "./types.js";

const CAPTURE_PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class StudioWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool EnumChildWindows(IntPtr hWndParent, EnumProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetDpiForWindow(IntPtr hWnd);

    public static List<IntPtr> GetChildren(IntPtr parent) {
        var list = new List<IntPtr>();
        EnumChildWindows(parent, (h, l) => { list.Add(h); return true; }, IntPtr.Zero);
        return list;
    }
}
"@

[void][StudioWin32]::SetProcessDPIAware()

$maxWidth = [int]($env:CAPTURE_MAX_WIDTH)
if ($maxWidth -le 0) { $maxWidth = 1280 }
$vpW = [int]($env:CAPTURE_VP_W)
$vpH = [int]($env:CAPTURE_VP_H)
$titleHint = $env:CAPTURE_TITLE_HINT

$procs = @(Get-Process -Name 'RobloxStudioBeta' -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })

if ($procs.Count -eq 0) {
    throw 'Roblox Studio window not found - ensure Roblox Studio is open with a visible place viewport'
}

$proc = $null
if ($titleHint) {
    $proc = $procs | Where-Object { $_.MainWindowTitle.IndexOf($titleHint, [StringComparison]::OrdinalIgnoreCase) -ge 0 } | Select-Object -First 1
}
if (-not $proc) {
    $proc = $procs | Sort-Object { $_.MainWindowTitle.Length } -Descending | Select-Object -First 1
}

$hwnd = $proc.MainWindowHandle
if ([StudioWin32]::IsIconic($hwnd)) {
    throw 'Roblox Studio window is minimized - restore the window to capture viewport'
}

$rect = New-Object StudioWin32+RECT
if (-not [StudioWin32]::GetClientRect($hwnd, [ref]$rect)) {
    throw 'Failed to read Roblox Studio window dimensions'
}
$w = $rect.Right - $rect.Left
$h = $rect.Bottom - $rect.Top
if ($w -lt 64 -or $h -lt 64) {
    throw "Roblox Studio window too small ($w x $h)"
}

$pt = New-Object StudioWin32+POINT
[void][StudioWin32]::ClientToScreen($hwnd, [ref]$pt)

$dpiScale = 1.0
try {
    $dpi = [StudioWin32]::GetDpiForWindow($hwnd)
    if ($dpi -gt 0) { $dpiScale = $dpi / 96.0 }
} catch {}

# Camera.ViewportSize may be logical or physical pixels, so accept either scale.
$crop = $null
if ($vpW -gt 0 -and $vpH -gt 0) {
    $bestScore = [double]::MaxValue
    foreach ($child in [StudioWin32]::GetChildren($hwnd)) {
        if (-not [StudioWin32]::IsWindowVisible($child)) { continue }
        $cr = New-Object StudioWin32+RECT
        if (-not [StudioWin32]::GetClientRect($child, [ref]$cr)) { continue }
        $cw = $cr.Right - $cr.Left
        $ch = $cr.Bottom - $cr.Top
        if ($cw -lt 64 -or $ch -lt 64) { continue }

        $sx = $cw / $vpW
        $sy = $ch / $vpH
        $scaleErr = [Math]::Min([Math]::Abs($sx - 1.0), [Math]::Abs($sx - $dpiScale) / $dpiScale)
        $aspectErr = [Math]::Abs($sx - $sy) / $sx
        if ($scaleErr -gt 0.04 -or $aspectErr -gt 0.04) { continue }

        $cp = New-Object StudioWin32+POINT
        [void][StudioWin32]::ClientToScreen($child, [ref]$cp)
        $ox = $cp.X - $pt.X
        $oy = $cp.Y - $pt.Y
        if ($ox -lt 0 -or $oy -lt 0 -or ($ox + $cw) -gt $w -or ($oy + $ch) -gt $h) { continue }

        $score = $scaleErr + $aspectErr
        if ($score -lt $bestScore) {
            $bestScore = $score
            $crop = New-Object System.Drawing.Rectangle($ox, $oy, $cw, $ch)
        }
    }
}

function Test-MostlyBlack([System.Drawing.Bitmap]$bmp, $region) {
    $stepX = [Math]::Max(1, [int]($region.Width / 24))
    $stepY = [Math]::Max(1, [int]($region.Height / 16))
    $total = 0
    $bright = 0
    for ($y = $region.Y + $stepY; $y -lt ($region.Y + $region.Height); $y += $stepY) {
        for ($x = $region.X + $stepX; $x -lt ($region.X + $region.Width); $x += $stepX) {
            $c = $bmp.GetPixel($x, $y)
            $total++
            if (($c.R + $c.G + $c.B) -gt 24) { $bright++ }
        }
    }
    return ($total -gt 0 -and ($bright / $total) -lt 0.02)
}

$region = $crop
if (-not $region) { $region = New-Object System.Drawing.Rectangle(0, 0, $w, $h) }

$rawBmp = New-Object System.Drawing.Bitmap($w, $h, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$method = 'print_window'
$gfx = [System.Drawing.Graphics]::FromImage($rawBmp)
try {
    $hdc = $gfx.GetHdc()
    try {
        # PW_RENDERFULLCONTENT = 2 captures hardware-composited (DirectX) content on Win10/11
        $ok = [StudioWin32]::PrintWindow($hwnd, $hdc, 2)
    } finally {
        $gfx.ReleaseHdc($hdc)
    }
    if (-not $ok -or (Test-MostlyBlack $rawBmp $region)) {
        $method = 'copy_from_screen'
        [void][StudioWin32]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 80
        $gfx.CopyFromScreen($pt.X, $pt.Y, 0, 0, $rawBmp.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
    }
} finally {
    $gfx.Dispose()
}

$srcBmp = $rawBmp
if ($crop) {
    $srcBmp = $rawBmp.Clone($crop, $rawBmp.PixelFormat)
    $rawBmp.Dispose()
}

$finalBmp = $srcBmp
if ($srcBmp.Width -gt $maxWidth) {
    $targetW = $maxWidth
    $targetH = [Math]::Max(1, [int][Math]::Round($srcBmp.Height * ($targetW / $srcBmp.Width)))
    $resized = New-Object System.Drawing.Bitmap($targetW, $targetH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $rgfx = [System.Drawing.Graphics]::FromImage($resized)
    try {
        $rgfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $rgfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $rgfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
        $rgfx.DrawImage($srcBmp, 0, 0, $targetW, $targetH)
    } finally {
        $rgfx.Dispose()
    }
    $srcBmp.Dispose()
    $finalBmp = $resized
}

try {
    $ms = New-Object System.IO.MemoryStream
    try {
        $finalBmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $b64 = [Convert]::ToBase64String($ms.ToArray())
    } finally {
        $ms.Dispose()
    }
    $result = @{
        ok = $true
        width = $finalBmp.Width
        height = $finalBmp.Height
        method = $method
        cropped = [bool]$crop
        base64 = $b64
    } | ConvertTo-Json -Compress
    [Console]::Out.Write($result)
} finally {
    $finalBmp.Dispose()
}
} catch {
    $errObj = @{
        ok = $false
        error = $_.Exception.Message
    } | ConvertTo-Json -Compress
    [Console]::Out.Write($errObj)
}
`;

const ENCODED_SCRIPT = Buffer.from(CAPTURE_PS_SCRIPT, "utf16le").toString("base64");

export async function captureStudioViewport(options: CaptureOptions = {}): Promise<CapturedViewport> {
  if (process.platform !== "win32") {
    throw new Error("Viewport capture is only supported on Windows (targets RobloxStudioBeta.exe)");
  }

  const maxWidth = Math.min(1280, Math.max(64, options.maxWidth ?? 1280));
  const [vpW, vpH] = options.viewportSize ?? [0, 0];

  return new Promise<CapturedViewport>((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", ENCODED_SCRIPT],
      {
        maxBuffer: 32 * 1024 * 1024,
        timeout: 15_000,
        windowsHide: true,
        env: {
          ...process.env,
          CAPTURE_MAX_WIDTH: String(maxWidth),
          CAPTURE_VP_W: String(Math.round(vpW)),
          CAPTURE_VP_H: String(Math.round(vpH)),
          CAPTURE_TITLE_HINT: options.titleHint ?? "",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message).trim();
          reject(new Error(`Viewport capture failed: ${detail}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as
            | {
                ok: true;
                width: number;
                height: number;
                method: "print_window" | "copy_from_screen";
                cropped: boolean;
                base64: string;
              }
            | { ok: false; error: string };
          if (!parsed.ok) {
            reject(new Error(parsed.error));
            return;
          }
          resolve({
            base64: parsed.base64,
            mimeType: "image/png",
            width: parsed.width,
            height: parsed.height,
            method: parsed.method,
            cropped: parsed.cropped,
          });
        } catch (parseErr) {
          reject(
            new Error(
              `Viewport capture returned invalid output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
            ),
          );
        }
      },
    );
  });
}
