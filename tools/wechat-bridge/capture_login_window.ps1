# Capture the WeChat login window (which shows the QR code) to a PNG file.
# The WeChatFerry get_qrcode RPC returns an empty string with WeChat 3.9.12.51, so the bridge
# mirrors the actual login window instead. Runs in the interactive desktop session (user pc).
param([Parameter(Mandatory = $true)][string]$OutFile)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WxLoginCap {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc p, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  public struct RECT { public int L, T, R, B; }
  public static void MakeDpiAware() {
    // Capture in physical pixels; otherwise the window rect is virtualized (e.g. 125% scaling)
    // while PrintWindow draws physical pixels, clipping the right/bottom of the login window.
    try { SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch { }
    try { SetProcessDPIAware(); } catch { }
  }
  public static IntPtr Find() {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      try { if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName != "WeChat") return true; } catch { return true; }
      var c = new System.Text.StringBuilder(128); GetClassName(h, c, 128);
      string cls = c.ToString();
      if (IsWindowVisible(h) && (cls.StartsWith("WeChatLoginWnd") || cls == "WeChatMainWndForPC")) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@

[WxLoginCap]::MakeDpiAware()
$h = [WxLoginCap]::Find()
if ($h -eq [IntPtr]::Zero) { Write-Output "NOWINDOW"; exit 2 }
$r = New-Object WxLoginCap+RECT
[WxLoginCap]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.R - $r.L
$hh = $r.B - $r.T
if ($w -le 0 -or $hh -le 0) { Write-Output "BADRECT"; exit 3 }
$bmp = New-Object System.Drawing.Bitmap $w, $hh
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [WxLoginCap]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
$bmp.Save($OutFile, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
if (-not $ok) { Write-Output "PRINTFAIL"; exit 4 }
Write-Output "OK"
