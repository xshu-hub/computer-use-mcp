// Process host for the shared stop ledger, progress overlay and desktop coordinator.
// Desktop workers continue to run windows-uia.ps1 on their assigned desktops.
using System;
using System.Text;
using System.IO;
using WcuTakeover;

internal static class WcuControlHost {
  static string Read(string[] args, ref int index, string name) {
    if (index + 1 >= args.Length || args[index] != name) return null;
    index += 2;
    return args[index - 1];
  }

  static bool Flag(string[] args, ref int index, string name) {
    if (index >= args.Length || args[index] != name) return false;
    index++;
    return true;
  }

  // Keep recovery identical to windows-takeover.ps1. The coordinator owns
  // the journal. Only the worker running in its Job performs desktop actions.
  static void RunDesktop(string root, string fixture, string workerShell) {
    string worker = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "windows-uia.ps1"));
    string shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
    if (workerShell != null) {
      if (!Path.IsPathRooted(workerShell) || !String.Equals(Path.GetFileName(workerShell), "pwsh.exe", StringComparison.OrdinalIgnoreCase))
        throw new ArgumentException("Invalid desktop PowerShell executable");
      shell = workerShell;
    }
    Action<string> recover;
    if (String.IsNullOrEmpty(fixture)) {
      recover = journal => Recover(root, journal);
    } else {
      // Test workers never perform desktop I/O and use a private marker.
      recover = journal => {
        if (!String.IsNullOrEmpty(journal)) File.Delete(journal + ".fixture");
      };
    }
    NativeControl.CoordinateDesktop(root, fixture, shell, worker, recover, typeof(WcuControlHost).Assembly.Location);
  }

  static void Recover(string root, string journal) {
    if (!String.IsNullOrEmpty(journal)) {
      WindowsComputerUseNative.RecoverTransaction(journal);
      if (File.Exists(journal + ".clipboard") || File.Exists(journal + ".clipboard.tmp")) {
        string result = WcuClipboardLease.Recover(journal);
        if (result == "busy" || result == "live-or-unknown")
          throw new IOException("COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING");
      }
    } else {
      foreach (string file in Directory.EnumerateFiles(root, "*.clipboard*")) {
        WcuClipboardRecovery.Sweep(root);
        break;
      }
    }
  }

  [STAThread]
  public static int Main(string[] args) {
    try {
      // All streams are redirected by the parent. Avoid allocating a
      // console window for each simultaneous connection.
      var utf8 = new UTF8Encoding(false);
      Console.SetIn(new StreamReader(Console.OpenStandardInput(), utf8));
      Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true });
      Console.SetError(new StreamWriter(Console.OpenStandardError(), utf8) { AutoFlush = true });
      int i = 0;
      string role = Read(args, ref i, "-Role");
      if (role == "input-state" && i == args.Length) {
        NativeControl.RunInputProbe(id => {
          var state = WcuInputHold.UserState();
          return new { id, ok=true, action="input_state", held=state.Held, heldKeys=state.HeldKeys,
            fullscreen=state.Fullscreen, notification=state.Notification, foreground=state.Foreground };
        });
        return 0;
      }
      string workerShell = role == "desktop" ? Read(args, ref i, "-WorkerShell") : null;
      string cancelEvent = Read(args, ref i, "-CancelEvent");
      bool test = Flag(args, ref i, "-TestMode");
      bool isolated = Flag(args, ref i, "-IsolatedProgress");
      bool shared = Flag(args, ref i, "-SharedLedger");
      bool latch = Flag(args, ref i, "-StopLatchUntilResume");
      string controlRoot = Read(args, ref i, "-ControlRoot");
      string fixture = Read(args, ref i, "-Fixture");
      if (i != args.Length || (fixture != null && (String.IsNullOrEmpty(fixture) ||
          Environment.GetEnvironmentVariable("NODE_ENV") != "test")))
        throw new ArgumentException("Invalid control arguments or fixture");
      if ((role == "stop" || role == "desktop") && cancelEvent == null && !test && !isolated && !shared && !latch) {
        string session = NativeControl.ResolveRoot(controlRoot, fixture);
        if (role == "desktop") RunDesktop(session, fixture, workerShell);
        else NativeControl.ObserveStop(session, fixture);
        return 0;
      }
      if (role != null || String.IsNullOrEmpty(cancelEvent) ||
          (isolated && (!shared || fixture == null)) || (!shared && (controlRoot != null || fixture != null || latch)))
        throw new ArgumentException("Invalid progress host arguments");
      if (shared) {
        string root = NativeControl.ResolveRoot(controlRoot, fixture);
        if (isolated) NativeControl.RunOverlayFixture(fixture);
        else Host.Run(cancelEvent, test, root, NativeControl.StopGroup(fixture), latch);
      } else {
        Host.Run(cancelEvent, test);
      }
      return 0;
    } catch (Exception error) {
      Console.Error.WriteLine(error.ToString());
      return 1;
    }
  }
}
