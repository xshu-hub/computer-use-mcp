# Queue an ordinary message to our own message-only STA window. A zero-time
# cancellation poll must not dispatch it, even if UIA attached COM to this STA.
$ErrorActionPreference = 'Stop'
if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') { throw 'Run with -Sta' }
. (Join-Path $PSScriptRoot '../scripts/windows-uia.ps1') -RecoveryLibrary
$probe = @'
public static class PollFixture {
  [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
  static extern System.IntPtr CreateWindowEx(int exStyle, string cls, string title, int style, int x, int y,
    int width, int height, System.IntPtr parent, System.IntPtr menu, System.IntPtr instance, System.IntPtr param);
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern bool DestroyWindow(System.IntPtr h);
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern uint GetQueueStatus(uint flags);
  [System.Runtime.InteropServices.DllImport("user32.dll")] static extern System.IntPtr SendMessageTimeout(
    System.IntPtr h, uint msg, System.IntPtr w, System.IntPtr l, uint flags, uint timeout, out System.UIntPtr result);
  public static System.IntPtr Hwnd;
  public static void Start() {
    Hwnd = CreateWindowEx(0, "STATIC", "WCU poll test", 0, 0, 0, 1, 1, new System.IntPtr(-3),
      System.IntPtr.Zero, System.IntPtr.Zero, System.IntPtr.Zero);
    if (Hwnd == System.IntPtr.Zero) throw new System.Exception("Cannot create test message window");
    var timer = System.Diagnostics.Stopwatch.StartNew();
    new System.Threading.Thread(() => {
      System.UIntPtr result;
      SendMessageTimeout(Hwnd, 0, System.IntPtr.Zero, System.IntPtr.Zero, 1, 4000, out result);
    }) { IsBackground = true }.Start();
    while (!Pending()) {
      if (timer.ElapsedMilliseconds > 1500) throw new System.Exception("No sent message queued");
      System.Threading.Thread.Sleep(1);
    }
  }
  public static bool Pending() { return (GetQueueStatus(64) & (64u << 16)) != 0; }
  public static void Close() { if (Hwnd != System.IntPtr.Zero) DestroyWindow(Hwnd); }
}
'@
Add-Type -TypeDefinition $probe
$name = 'Local\WcuPoll-' + [guid]::NewGuid().ToString('N')
$cancel = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, $name)
$mutex = [Threading.Mutex]::new($false)
try {
  [WindowsComputerUseNative]::BeginTransaction($name, '')
  [WindowsComputerUseNative]::ThrowIfCancelled()
  [PollFixture]::Start()
  [WindowsComputerUseNative]::ThrowIfCancelled()
  if (-not [PollFixture]::Pending()) { throw 'Cancellation check dispatched pending STA messages' }
  if (-not [WindowsComputerUseNative]::PollHandle($mutex)) { throw 'Free mutex was unavailable' }
  try {
    if (-not [PollFixture]::Pending()) { throw 'Input mutex check dispatched pending STA messages' }
  } finally { $mutex.ReleaseMutex() }
  [void]$cancel.Set()
  $stopped = $false
  try { [WindowsComputerUseNative]::ThrowIfCancelled() }
  catch { if ($_.Exception.Message -notmatch 'COMPUTER_USE_CANCELLED') { throw }; $stopped = $true }
  if (-not $stopped) { throw 'Signaled cancellation was missed' }
} finally {
  [PollFixture]::Close()
  [WindowsComputerUseNative]::EndTransaction()
  $mutex.Dispose()
  $cancel.Dispose()
}
Write-Output 'PASS STA cancel poll with queued WM_NULL, followed by signaled cancellation'
