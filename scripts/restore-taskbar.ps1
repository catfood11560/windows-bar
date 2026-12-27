# Waits outside the dock's job, removes its AppBar, and restores the first taskbar snapshot.
param([int]$dockPid, [int]$state, [string]$dockHwnd = '', [string]$stateFile = '', [string]$hwndFile = '')
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $dockPid -ErrorAction SilentlyContinue
if ($p) { $p.WaitForExit() }
# A normal restore deletes the snapshot; an old watchdog must not undo a later session.
if ($stateFile) {
  try {
    if (!(Test-Path -LiteralPath $stateFile)) { exit 0 }
    $state = [int]([IO.File]::ReadAllText($stateFile).Trim())
    if ($state -lt 0 -or $state -gt 3) { throw 'Invalid taskbar state snapshot' }
  } catch {
    # Fallback to the initial state passed on the command line when the file is unreadable/corrupt.
    if ($state -lt 0 -or $state -gt 3) { $state = 2 }
  }
}
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Tb {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)]
  public struct MONITORINFO { public uint cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; }
  [StructLayout(LayoutKind.Sequential)]
  public struct APPBARDATA { public uint cbSize; public IntPtr hWnd; public uint msg; public uint edge; public int l, t, r, b; public IntPtr lParam; }
  [DllImport("shell32.dll")] public static extern UIntPtr SHAppBarMessage(uint m, ref APPBARDATA d);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string c, string t);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr MonitorFromWindow(IntPtr h, uint flags);
  [DllImport("user32.dll")] public static extern bool GetMonitorInfoW(IntPtr mon, ref MONITORINFO info);
  [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr dpiContext);
  public static void Restore(int state, long[] dockHwnds, string[] secondaryMonitors, bool restoreAllSecondary) {
    // Match physical pixel origins stored by the DPI-aware dock even on scaled displays.
    try { SetThreadDpiAwarenessContext((IntPtr)(-4)); } catch {}
    var d = new APPBARDATA();
    d.cbSize = (uint)Marshal.SizeOf(d);
    if (dockHwnds != null) {
      foreach (var hwnd in dockHwnds) {
        // Skip handles that are currently live windows (e.g., reused by another process after exit).
        if (hwnd == 0 || IsWindow((IntPtr)hwnd)) continue;
        try {
          d.hWnd = (IntPtr)hwnd;
          SHAppBarMessage(1, ref d); // ABM_REMOVE: release each dead dock's reservation first.
        } catch {}
      }
      d.hWnd = IntPtr.Zero;
    }
    d.lParam = (IntPtr)state;
    try { SHAppBarMessage(10, ref d); } catch {}
    var secSet = new HashSet<string>(secondaryMonitors ?? new string[0], StringComparer.Ordinal);
    var classes = (restoreAllSecondary || secSet.Count > 0) ? new[] { "Shell_TrayWnd", "Shell_SecondaryTrayWnd" } : new[] { "Shell_TrayWnd" };
    foreach (var cls in classes) {
      var tray = IntPtr.Zero;
      while ((tray = FindWindowExW(IntPtr.Zero, tray, cls, null)) != IntPtr.Zero) {
        uint pid;
        if (GetWindowThreadProcessId(tray, out pid) == 0 || pid == 0) continue;
        if (cls == "Shell_SecondaryTrayWnd" && !restoreAllSecondary) {
          var mon = MonitorFromWindow(tray, 2);
          var mi = new MONITORINFO();
          mi.cbSize = (uint)Marshal.SizeOf(mi);
          if (!GetMonitorInfoW(mon, ref mi)) continue;
          var origin = string.Format("{0},{1}", mi.rcMonitor.l, mi.rcMonitor.t);
          if (!secSet.Contains(origin)) continue;
        }
        try { if (System.Diagnostics.Process.GetProcessById((int)pid).ProcessName == "explorer") ShowWindow(tray, 8); } catch {}
      }
    }
  }
}
"@
$hwndSet = New-Object 'System.Collections.Generic.HashSet[long]'
$secondarySet = New-Object 'System.Collections.Generic.HashSet[string]'
$restoreAllSecondary = $false
if ($dockHwnd) {
  foreach ($part in $dockHwnd.Split(',')) {
    $val = [long]0
    if ([Int64]::TryParse($part.Trim(), [ref]$val) -and $val -gt 0) { [void]$hwndSet.Add($val) }
  }
}
if ($hwndFile) {
  try {
    if (Test-Path -LiteralPath $hwndFile) {
      $raw = [IO.File]::ReadAllText($hwndFile).Trim()
      if ($raw.StartsWith('{')) {
        $json = $raw | ConvertFrom-Json
        if ($null -ne $json.hwnds) {
          foreach ($entry in $json.hwnds) {
            $val = [long]0
            if ([Int64]::TryParse([string]$entry, [ref]$val) -and $val -gt 0) { [void]$hwndSet.Add($val) }
          }
        }
        if ($null -ne $json.secondaryMonitors) {
          foreach ($origin in $json.secondaryMonitors) {
            if ($origin -is [string] -and $origin.Length -gt 0) { [void]$secondarySet.Add($origin) }
          }
        } elseif ($null -ne $json.secondary -and [bool]$json.secondary) {
          $restoreAllSecondary = $true
        }
      } elseif ($raw) {
        # Legacy CSV fallback.
        $restoreAllSecondary = $true
        foreach ($part in $raw.Split(',')) {
          $val = [long]0
          if ([Int64]::TryParse($part.Trim(), [ref]$val) -and $val -gt 0) { [void]$hwndSet.Add($val) }
        }
      }
    }
  } catch {}
}
[long[]]$hwndList = @($hwndSet)
[string[]]$secondaryList = @($secondarySet)
[Tb]::Restore($state, $hwndList, $secondaryList, $restoreAllSecondary)
try {
  if ($hwndFile -and (Test-Path -LiteralPath $hwndFile)) { Remove-Item -LiteralPath $hwndFile -Force -ErrorAction SilentlyContinue }
} catch {}
# Keep the snapshot after a crash so the next dock never captures dirty shell state.
