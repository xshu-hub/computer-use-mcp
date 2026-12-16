# Local input fixture. Only the parent test's visible progress helper and this
# process's blank receiver may be in the foreground or under the pointer.
param([Parameter(Mandatory)][string]$Fixture)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($env:WCU_RUN_LIVE_DESKTOP -cne '1' -or $Fixture -cnotmatch '^[a-f0-9]{32}$' -or
    $env:WCU_TEST_STOP_GROUP -cne "wcu-test-$Fixture") { throw 'Missing exclusive desktop fixture' }
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class OverlayReceiver {
  [StructLayout(LayoutKind.Sequential)]
  public struct Point { public int x, y; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point point);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point point);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
  [DllImport("user32.dll")] static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);

  public static void CheckUp() {
    foreach (int key in new[] {1,2,4,5,6,16,17,18,91,92,0x87})
      if (GetAsyncKeyState(key) < 0) throw new InvalidOperationException("Input is already held");
  }
  public static void Toggle() {
    try { keybd_event(0x87, 0, 0, UIntPtr.Zero); } // F24, no modifiers
    finally { keybd_event(0x87, 0, 2, UIntPtr.Zero); }
  }
  public static void Left(bool down) { mouse_event(down ? 2u : 4u,0,0,0,UIntPtr.Zero); }
}
'@
[void][OverlayReceiver]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
$area = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
if ($area.Width -lt 720 -or $area.Height -lt 500) { throw 'Need a 720 by 500 pixel test area' }
$form = New-Object System.Windows.Forms.Form
$form.Text = 'Computer Use MCP - overlay test receiver'
$form.FormBorderStyle = 'None'
$form.StartPosition = 'Manual'
$form.Bounds = [Drawing.Rectangle]::new(($area.X + 30), ($area.Y + 30), 640, 420)
$form.BackColor = [Drawing.Color]::SteelBlue
$form.ShowInTaskbar = $false
$script:received = 0
$form.Add_MouseUp({ $script:received++ })
$point = New-Object OverlayReceiver+Point
if (-not [OverlayReceiver]::GetCursorPos([ref]$point)) { throw 'Cannot access the input desktop' }

function Assert-OverlayTestWindow([IntPtr]$Overlay, [uint32]$Owner) {
  [uint32]$actual = 0
  if ($Overlay -eq [IntPtr]::Zero -or $Owner -eq 0 -or
      -not [OverlayReceiver]::IsWindowVisible($Overlay) -or
      -not [OverlayReceiver]::GetWindowThreadProcessId($Overlay, [ref]$actual) -or $actual -ne $Owner) {
    throw 'Expected the active test helper'
  }
  $front = [OverlayReceiver]::GetForegroundWindow()
  if ($front -ne $form.Handle -and $front -ne $Overlay) { throw 'Test windows lost focus' }
}
function Assert-OverlayPointerTarget([IntPtr]$Window, [int]$X, [int]$Y, [switch]$BeforeMove) {
  $p = New-Object OverlayReceiver+Point
  if ($BeforeMove) { $p.x = $X; $p.y = $Y }
  else {
    if (-not [OverlayReceiver]::GetCursorPos([ref]$p)) { throw 'Cannot verify pointer' }
    if ($p.x -ne $X -or $p.y -ne $Y) {
      if ($form.Bounds.Contains($p.x, $p.y)) {
        throw ("Pointer changed inside test area by {0}, {1} px" -f ($p.x - $X), ($p.y - $Y))
      }
      throw 'Pointer moved outside test area'
    }
  }
  if ([OverlayReceiver]::WindowFromPoint($p) -ne $Window) { throw 'Pointer target changed' }
}
function Invoke-OverlayTestGesture($Request) {
  $overlay = [IntPtr]::new([long]$Request.window)
  Assert-OverlayTestWindow $overlay $Request.owner
  [OverlayReceiver]::CheckUp()
  if ($Request.action -eq 'toggle') { [OverlayReceiver]::Toggle(); return }
  if ($Request.action -notin @('pass', 'drag')) { throw 'Unknown fixture action' }
  $drag = $Request.action -eq 'drag'
  $target = if ($drag) { $overlay } else { $form.Handle }
  $x = [int]$Request.x + 108
  $y = [int]$Request.y + 20
  if (-not $form.Bounds.Contains($x, $y) -or -not $form.Bounds.Contains(($x + 64), ($y + 32))) {
    throw 'Gesture must stay within the test rectangle'
  }
  Assert-OverlayPointerTarget $target $x $y -BeforeMove
  if (-not [OverlayReceiver]::SetCursorPos($x, $y)) { throw 'Could not place pointer' }
  $script:lastX = $x
  $script:lastY = $y
  Start-Sleep -Milliseconds 70
  Assert-OverlayTestWindow $overlay $Request.owner
  Assert-OverlayPointerTarget $target $x $y
  [OverlayReceiver]::CheckUp()
  try {
    [OverlayReceiver]::Left($true)
    if ($drag) {
      for ($i = 1; $i -le 8; $i++) {
        Start-Sleep -Milliseconds 45
        Assert-OverlayTestWindow $overlay $Request.owner
        Assert-OverlayPointerTarget $target ($x + 8 * ($i - 1)) ($y + 4 * ($i - 1))
        if (-not [OverlayReceiver]::SetCursorPos(($x + 8 * $i), ($y + 4 * $i))) { throw 'Drag interrupted' }
        $script:lastX = $x + 8 * $i
        $script:lastY = $y + 4 * $i
      }
      Start-Sleep -Milliseconds 60
      Assert-OverlayTestWindow $overlay $Request.owner
      Assert-OverlayPointerTarget $target ($x + 64) ($y + 32)
    }
  } finally { [OverlayReceiver]::Left($false) }
}
function Write-OverlayFixtureResult($Value) {
  [Console]::WriteLine(($Value | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
}
$stream = [IO.StreamReader]::new([Console]::OpenStandardInput())
try {
  $form.Show()
  $form.BringToFront()
  $form.Activate()
  [void][OverlayReceiver]::SetForegroundWindow($form.Handle)
  $until = [DateTime]::UtcNow.AddSeconds(3)
  do {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 20
  } while ([OverlayReceiver]::GetForegroundWindow() -ne $form.Handle -and [DateTime]::UtcNow -lt $until)
  if ([OverlayReceiver]::GetForegroundWindow() -ne $form.Handle) { throw 'Receiver did not get focus' }
  [OverlayReceiver]::CheckUp()
  Write-OverlayFixtureResult @{ ready = $true; x = ($form.Left + 40); y = ($form.Top + 48) }
  $until = [DateTime]::UtcNow.AddMinutes(1)
  while ($form.Visible -and [DateTime]::UtcNow -lt $until) {
    $line = $stream.ReadLineAsync()
    while (-not $line.IsCompleted -and $form.Visible -and [DateTime]::UtcNow -lt $until) {
      [System.Windows.Forms.Application]::DoEvents()
      Start-Sleep -Milliseconds 10
    }
    if (-not $form.Visible -or -not $line.IsCompleted -or -not $line.Result) { break }
    $request = $line.Result | ConvertFrom-Json
    Invoke-OverlayTestGesture $request
    Start-Sleep -Milliseconds 120
    [System.Windows.Forms.Application]::DoEvents()
    [OverlayReceiver]::CheckUp()
    Write-OverlayFixtureResult @{ action = $request.action; clicks = $script:received; released = $true }
  }
} finally {
  $current = New-Object OverlayReceiver+Point
  if ($null -ne $script:lastX -and [OverlayReceiver]::GetCursorPos([ref]$current) -and
      $current.x -eq $script:lastX -and $current.y -eq $script:lastY) {
    [void][OverlayReceiver]::SetCursorPos($point.x, $point.y)
  }
  $form.Dispose()
  $stream.Dispose()
}
