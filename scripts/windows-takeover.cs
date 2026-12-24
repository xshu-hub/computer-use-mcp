// Windows overlay for Computer Use MCP. Uses only framework APIs and never synthesizes input.
using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Runtime.InteropServices;
using System.Threading;
using System.IO;
using System.Security.AccessControl;
using System.IO.MemoryMappedFiles;
using System.Security.Principal;
#if WCU_CORE
using System.Text.Json;
#else
using System.Web.Script.Serialization;
#endif
using System.Windows.Forms;

namespace WcuTakeover {
  // PowerShell 7 uses modern .NET, where System.Web's serializer is unavailable.
  // Keep the command dictionary's primitive/array shapes identical on both runtimes.
  internal sealed class CommandJson {
#if WCU_CORE
    public string Serialize(object value) { return JsonSerializer.Serialize(value); }
    public T Deserialize<T>(string text) {
      using (var document = JsonDocument.Parse(text)) return (T)ConvertValue(document.RootElement);
    }
    static object ConvertValue(JsonElement value) {
      switch (value.ValueKind) {
        case JsonValueKind.Object:
          var map = new Dictionary<string,object>();
          foreach (var entry in value.EnumerateObject()) map.Add(entry.Name, ConvertValue(entry.Value));
          return map;
        case JsonValueKind.Array:
          var items = new List<object>();
          foreach (var entry in value.EnumerateArray()) items.Add(ConvertValue(entry));
          return items.ToArray();
        case JsonValueKind.String: return value.GetString();
        case JsonValueKind.Number:
          long integer;
          if (value.TryGetInt64(out integer)) return integer;
          return value.GetDouble();
        case JsonValueKind.True: return true;
        case JsonValueKind.False: return false;
        default: return null;
      }
    }
#else
    readonly JavaScriptSerializer inner = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024 };
    public string Serialize(object value) { return inner.Serialize(value); }
    public T Deserialize<T>(string text) { return inner.Deserialize<T>(text); }
#endif
  }
  // This stores the Windows session identity independently of MCP data roots.
  internal static class SessionFiles {
    internal static string Sid {
      get { using (var identity = WindowsIdentity.GetCurrent()) return identity.User.Value; }
    }

    internal static string Root(string basePath, string fixture) {
      string suffix = fixture ?? Sid + "-" + System.Diagnostics.Process.GetCurrentProcess().SessionId;
      string parent = String.IsNullOrEmpty(basePath) ?
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) : Path.GetFullPath(basePath);
      string path = Path.Combine(parent, "computer-use-mcp-control-" + suffix);
      var user = new SecurityIdentifier(Sid);
      var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
      var security = new DirectorySecurity();
      security.SetOwner(user);
      security.SetAccessRuleProtection(true, false);
      foreach (var identity in new[] { user, system })
        security.AddAccessRule(new FileSystemAccessRule(identity, FileSystemRights.FullControl,
          InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      var directory = new DirectoryInfo(path);
      if (!directory.Exists) directory.Create(security);
      directory.Refresh();
      if ((directory.Attributes & FileAttributes.ReparsePoint) != 0)
        throw new IOException("The Windows control directory must be a local directory");
      var actual = directory.GetAccessControl();
      if (!user.Equals(actual.GetOwner(typeof(SecurityIdentifier))))
        throw new UnauthorizedAccessException("The Windows control directory has a different owner");
      foreach (FileSystemAccessRule rule in actual.GetAccessRules(true, true, typeof(SecurityIdentifier)))
        if (rule.AccessControlType == AccessControlType.Allow && !user.Equals(rule.IdentityReference) && !system.Equals(rule.IdentityReference))
          throw new UnauthorizedAccessException("The Windows control directory grants access to another account");
      return path;
    }

    internal static long Now() { return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
    internal static bool TryLock(Mutex mutex, int ms) {
      try { return mutex.WaitOne(ms); }
      catch (AbandonedMutexException) { return true; }
    }

    internal static Dictionary<string,object> Read(string file) {
      try { return new CommandJson().Deserialize<Dictionary<string,object>>(File.ReadAllText(file)); }
      catch (FileNotFoundException) { return null; }
    }

    internal static void Save(string file, object value) {
      string staged = file + ".pending";
      byte[] bytes = System.Text.Encoding.UTF8.GetBytes(new CommandJson().Serialize(value));
      using (var stream = new FileStream(staged, FileMode.Create, FileAccess.Write, FileShare.None)) {
        stream.Write(bytes, 0, bytes.Length);
        stream.Flush(true);
      }
      for (int attempt = 0; ; attempt++) {
        try {
          if (File.Exists(file)) File.Replace(staged, file, null);
          else File.Move(staged, file);
          return;
        } catch (IOException error) {
          int code = error.HResult & 0xffff;
          if (attempt >= 4 || (code != 32 && code != 33)) throw;
          Thread.Sleep(5 << attempt);
        }
      }
    }

    internal static T Get<T>(Dictionary<string,object> map, string key, T fallback) {
      object value;
      if (!map.TryGetValue(key, out value) || value == null) return fallback;
      return (T)Convert.ChangeType(value, typeof(T), System.Globalization.CultureInfo.InvariantCulture);
    }
  }

  internal sealed class StopState {
    internal readonly Dictionary<string,object> Data;
    internal StopState(Dictionary<string,object> data) { Data = data; }
    internal long Generation { get { return SessionFiles.Get(Data, "stopGeneration", 0L); } }
    internal bool Latched { get { return SessionFiles.Get(Data, "latched", false); } }
    internal bool ExplicitOnly { get { return SessionFiles.Get(Data, "explicitOnly", false); } }
    internal long StoppedAt { get { return SessionFiles.Get(Data, "stoppedAt", 0L); } }
    internal long ResumeGeneration { get { return SessionFiles.Get(Data, "resumeGeneration", 0L); } }
    internal object Snapshot() {
      return new { stopGeneration=Generation, latched=Latched, stoppedAt=StoppedAt, resumeGeneration=ResumeGeneration, explicitOnly=ExplicitOnly };
    }
  }

  // The legacy mapping remains exactly 8 bytes. A separate short marker
  // lets the keyboard thread signal a new stop without waiting on file I/O.
  internal sealed class StopLedger : IDisposable {
    readonly string file;
    readonly Mutex mutex, markerMutex;
    readonly MemoryMappedFile legacy, marker, noticeMap;
    readonly MemoryMappedViewAccessor counter, pending, notice;
    readonly EventWaitHandle stopEvent;

    internal StopLedger(string group, string root) {
      file = Path.Combine(root, "stop-ledger.json");
      mutex = new Mutex(false, group + "-lock");
      markerMutex = new Mutex(false, group + "-pending-lock");
      legacy = MemoryMappedFile.CreateOrOpen(group, 8);
      counter = legacy.CreateViewAccessor(0, 8);
      marker = MemoryMappedFile.CreateOrOpen(group + "-pending-v2", 32);
      pending = marker.CreateViewAccessor(0, 32);
      noticeMap = MemoryMappedFile.CreateOrOpen(group + "-stop-notice-v1", 32);
      notice = noticeMap.CreateViewAccessor(0, 32);
      stopEvent = new EventWaitHandle(false, EventResetMode.ManualReset, group + "-signal");
      Marker(false, false);
    }

    struct Stamp {
      internal string Epoch;
      internal long Sequence;
      internal long ExplicitSequence;
    }

    Stamp Marker(bool publish, bool reset, bool explicitOnly = false) {
      if (!SessionFiles.TryLock(markerMutex, 50)) throw new TimeoutException("COMPUTER_USE_STOP_MARKER_BUSY");
      try {
        byte[] bytes = new byte[16];
        pending.ReadArray(0, bytes, 0, bytes.Length);
        var epoch = new Guid(bytes);
        if (epoch == Guid.Empty) {
          epoch = Guid.NewGuid();
          pending.WriteArray(0, epoch.ToByteArray(), 0, 16);
        }
        long sequence = pending.ReadInt64(16);
        if (publish) {
          pending.Write(16, ++sequence);
          if (explicitOnly) pending.Write(24, sequence);
          stopEvent.Set();
        }
        if (reset) stopEvent.Reset();
        return new Stamp { Epoch = epoch.ToString("N"), Sequence = sequence, ExplicitSequence = pending.ReadInt64(24) };
      } finally { markerMutex.ReleaseMutex(); }
    }

    internal void Mark(bool explicitOnly = false) { Marker(true, false, explicitOnly); }
    internal bool HasStopSignal { get { return stopEvent.WaitOne(0); } }
    internal WaitHandle Signal { get { return stopEvent; } }
    internal bool CounterChanged(StopState state) {
      return counter.ReadInt64(0) != SessionFiles.Get(state.Data, "mappingCounter", 0L);
    }

    static void Latch(Dictionary<string,object> data, long count, long now) {
      data["stopGeneration"] = checked(SessionFiles.Get(data, "stopGeneration", 0L) + count);
      data["latched"] = true;
      data["stoppedAt"] = now;
      data["reportedBy"] = null;
    }

    // Peers must be able to stop work while Flush(true) and File.Replace
    // are still pending. A notice can only latch a newer stop. Admission,
    // resume and generation checks always take the durable ledger lock.
    void NotifyStop(StopState state) {
      if (!SessionFiles.TryLock(markerMutex, 0)) return;
      try {
        notice.Write(0, 0L);
        notice.Write(8, state.ResumeGeneration);
        notice.Write(16, state.StoppedAt);
        notice.Write(24, state.ExplicitOnly ? 1L : 0L);
        notice.Write(0, state.Generation);
      } finally { markerMutex.ReleaseMutex(); }
    }

    internal StopState ReadNotice(long generation, long resumed) {
      if (!SessionFiles.TryLock(markerMutex, 0)) return null;
      try {
        long next = notice.ReadInt64(0);
        long resume = notice.ReadInt64(8);
        if (!HasStopSignal || next <= generation || resume < resumed) return null;
        return new StopState(new Dictionary<string,object> {
          { "stopGeneration", next }, { "latched", true }, { "resumeGeneration", resume },
          { "stoppedAt", notice.ReadInt64(16) }, { "explicitOnly", notice.ReadInt64(24) != 0 }
        });
      } finally { markerMutex.ReleaseMutex(); }
    }

    StopState Reconcile(long now) {
      var data = SessionFiles.Read(file) ?? new Dictionary<string,object> { {"schemaVersion",1}, {"stopGeneration",0}, {"latched",false} };
      if (SessionFiles.Get(data, "schemaVersion", 0) != 1) throw new IOException("Unsupported stop ledger");
      long current = counter.ReadInt64(0);
      long watermark = SessionFiles.Get(data, "mappingCounter", 0L);
      long owed = SessionFiles.Get(data, "broadcastCounter", 0L);
      if (owed > 0) {
        // Recover a publish interrupted before updating the legacy mapping.
        if (current < owed) { counter.Write(0, owed); current = owed; }
        watermark = owed;
        data.Remove("broadcastCounter");
      }
      bool dirty = current != SessionFiles.Get(data, "mappingCounter", 0L) || owed > 0;
      if (current != watermark) {
        long legacyStops = current >= watermark ? current - watermark : Math.Max(0, current);
        if (legacyStops > 0) Latch(data, legacyStops, now);
      }
      data["mappingCounter"] = current;
      var stamp = Marker(false, false);
      long prior = String.Equals(stamp.Epoch, SessionFiles.Get(data, "pendingEpoch", "")) ?
        SessionFiles.Get(data, "pendingSequence", 0L) : 0;
      if (stamp.Sequence > prior) {
        long count = stamp.Sequence - prior;
        Latch(data, count, now);
        if (stamp.ExplicitSequence > prior) data["explicitOnly"] = true;
        data["pendingEpoch"] = stamp.Epoch;
        data["pendingSequence"] = stamp.Sequence;
        data["broadcastCounter"] = checked(current + count);
        NotifyStop(new StopState(data));
        SessionFiles.Save(file, data);
        current += count;
        counter.Write(0, current);
        data.Remove("broadcastCounter");
        data["mappingCounter"] = current;
        dirty = true;
      }
      if (dirty) SessionFiles.Save(file, data);
      var state = new StopState(data);
      if (state.Latched) stopEvent.Set();
      return state;
    }

    internal StopState Read(int waitMs) {
      if (!SessionFiles.TryLock(mutex, waitMs)) return null;
      try { return Reconcile(SessionFiles.Now()); }
      finally { mutex.ReleaseMutex(); }
    }

    internal StopState Update(string command, long expected, string source, bool latch, long now, out bool accepted) {
      if (!SessionFiles.TryLock(mutex, 1000)) throw new TimeoutException("COMPUTER_USE_STOP_LEDGER_BUSY");
      try {
          if (command == "publish") Mark(latch);
        var state = Reconcile(now);
        accepted = command == "publish" || (!state.Latched &&
          (command == "admit" || expected == state.Generation));
        if (!state.Latched || command == "publish") return state;
        bool reported = SessionFiles.Get(state.Data, "reportedBy", "") != "";
        bool explicitResume = command == "resume" && expected == state.Generation;
          bool hard = state.ExplicitOnly || latch;
          bool trustedTurn = command == "turn" && expected == state.Generation && !hard;
          bool cooldown = command == "admit" && !hard && reported && now - state.StoppedAt >= 30000;
        if (explicitResume || trustedTurn || cooldown) {
          var stamp = Marker(false, true);
          long processed = stamp.Epoch == SessionFiles.Get(state.Data, "pendingEpoch", "") ?
            SessionFiles.Get(state.Data, "pendingSequence", 0L) : 0;
          if (stamp.Sequence != processed)
            return Reconcile(now);
          state.Data["latched"] = false;
            state.Data["explicitOnly"] = false;
          state.Data["resumeGeneration"] = checked(state.ResumeGeneration + 1);
          state.Data["resumedBy"] = source;
          state.Data["resumedAt"] = now;
          SessionFiles.Save(file, state.Data);
          state = Reconcile(now);
          accepted = !state.Latched;
          } else if (command == "admit" && (!reported || latch && !state.ExplicitOnly)) {
            if (!reported) state.Data["reportedBy"] = source;
            if (latch) state.Data["explicitOnly"] = true;
          SessionFiles.Save(file, state.Data);
        }
        return state;
      } finally { mutex.ReleaseMutex(); }
    }

    internal void LegacyPublish() {
      if (!SessionFiles.TryLock(mutex, 1000)) throw new TimeoutException("COMPUTER_USE_STOP_LEDGER_BUSY");
      try { counter.Write(0, counter.ReadInt64(0) + 1); }
      finally { mutex.ReleaseMutex(); }
    }

    public void Dispose() {
      stopEvent.Dispose(); notice.Dispose(); noticeMap.Dispose(); pending.Dispose(); marker.Dispose(); markerMutex.Dispose();
      counter.Dispose(); legacy.Dispose(); mutex.Dispose();
    }
  }

  internal sealed class ControlPipe {
    readonly System.Collections.Concurrent.ConcurrentQueue<string> lines = new System.Collections.Concurrent.ConcurrentQueue<string>();
    readonly AutoResetEvent wake = new AutoResetEvent(false);
    volatile bool disconnected;
    internal bool Disconnected { get { return disconnected; } }

    internal ControlPipe() {
      new Thread(() => {
        try {
          string line;
          while ((line = Console.ReadLine()) != null) { lines.Enqueue(line); wake.Set(); }
          } catch (IOException) {
            // A broken stdin pipe is a frontend disconnect.
          } finally { disconnected = true; wake.Set(); }
      }) { IsBackground = true, Name = "WCU native control input" }.Start();
    }

    internal bool Next(out string line) { return lines.TryDequeue(out line); }
    internal void Wake() { wake.Set(); }
    internal WaitHandle InputReady { get { return wake; } }
    internal void Wait(int milliseconds) { wake.WaitOne(milliseconds); }
    internal void Emit(object message) { Console.WriteLine(new CommandJson().Serialize(message)); Console.Out.Flush(); }
  }

  public static class NativeControl {
    public static string ResolveRoot(string basePath, string fixture) {
      return SessionFiles.Root(basePath, String.IsNullOrEmpty(fixture) ? null : Guid.ParseExact(fixture, "N").ToString("N"));
    }

    public static string StopGroup(string fixture) {
      if (String.IsNullOrEmpty(fixture)) return LegacyStopGroup(null, false);
      if (Environment.GetEnvironmentVariable("NODE_ENV") != "test")
        throw new InvalidOperationException("A native fixture requires NODE_ENV=test");
      return "Local\\WCU-Test-AllStop-" + Guid.ParseExact(fixture, "N").ToString("N");
    }

    public static string LegacyStopGroup(string eventName, bool testMode) {
      if (!testMode) return "Local\\WCU-AllStop-v1-" + SessionFiles.Sid;
      string group = Environment.GetEnvironmentVariable("NODE_ENV") == "test" ?
        Environment.GetEnvironmentVariable("WCU_TEST_STOP_GROUP") : null;
      return String.IsNullOrEmpty(group) ? eventName + "-test-stop" : group;
    }

    public static void RunOverlayFixture(string fixture) {
      if (String.IsNullOrEmpty(fixture)) throw new InvalidOperationException("An isolated overlay requires a test fixture");
      StopGroup(fixture);
      OverlayFixture.Run();
    }

    public static void CoordinateDesktop(string root, string fixture, string executable, string script, Action<string> recover) {
      CoordinateDesktop(root, fixture, executable, script, recover, null);
    }

    public static void CoordinateDesktop(string root, string fixture, string executable, string script, Action<string> recover, string probeHost) {
      using (var coordinator = new DesktopCoordinator(root, fixture, executable, script, recover, probeHost)) coordinator.Run();
    }

    // Keep the read-only probe in its own killable process, independent of the
    // action worker, with the same handshake and request IDs as the script.
    public static void RunInputProbe(Func<int,object> read) {
      var json = new CommandJson();
      using (var process = System.Diagnostics.Process.GetCurrentProcess())
        Console.WriteLine(json.Serialize(new { type="ready", protocol=1, pid=process.Id }));
      string line;
      while ((line = Console.ReadLine()) != null) {
        var request = json.Deserialize<Dictionary<string,object>>(line);
        int id = SessionFiles.Get(request, "id", 0);
        if (id < 1 || SessionFiles.Get(request, "action", "") != "input_state")
          throw new InvalidDataException("Expected an input state request");
        Console.WriteLine(json.Serialize(read(id)));
      }
    }

    public static void ObserveStop(string root, string fixture) {
      var pipe = new ControlPipe();
      using (var stop = new StopLedger(StopGroup(fixture), root)) {
        var state = stop.Read(1000);
        if (state == null) throw new TimeoutException("COMPUTER_USE_STOP_LEDGER_BUSY");
        var observed = state;
        var events = new WaitHandle[] { pipe.InputReady, stop.Signal };
        var audit = System.Diagnostics.Stopwatch.StartNew();
        pipe.Emit(new { kind = "ready", state = state.Snapshot(), root = root });
        while (!pipe.Disconnected) {
          string line;
          while (pipe.Next(out line)) {
            object id = null;
            try {
              var command = new CommandJson().Deserialize<Dictionary<string,object>>(line);
              id = SessionFiles.Get(command, "id", 0);
              string op = SessionFiles.Get(command, "command", "");
              long now = String.IsNullOrEmpty(fixture) ? SessionFiles.Now() : SessionFiles.Get(command, "now", SessionFiles.Now());
              bool accepted = true;
              if (op == "legacy_publish" && !String.IsNullOrEmpty(fixture)) {
                stop.LegacyPublish();
                state = stop.Read(1000);
                } else if (op == "mark" && !String.IsNullOrEmpty(fixture)) {
                  stop.Mark(SessionFiles.Get(command, "latch", false));
                  state = stop.Read(1000);
              } else if (op == "read") state = stop.Read(1000);
              else if (op == "admit" || op == "resume" || op == "turn" || op == "publish")
                state = stop.Update(op, SessionFiles.Get(command, "expectedGeneration", -1L),
                  SessionFiles.Get(command, "source", "standalone"), SessionFiles.Get(command, "latch", false), now, out accepted);
              else throw new ArgumentException("Unknown stop command");
              if (state == null) throw new TimeoutException("COMPUTER_USE_STOP_LEDGER_BUSY");
              pipe.Emit(new { id, ok = true, accepted, state = state.Snapshot() });
            } catch (Exception e) { pipe.Emit(new { id, ok = false, error = e.Message }); }
          }
          // A stop signals every listener before the publisher commits the
          // journal. Queue briefly for that commit instead of racing other
          // readers with TryLock(0) on every timer tick. The shared counter
          // also detects a stop and resume between observations. Reconcile
          // from disk periodically even if the shared objects do not change.
          if (observed.Latched || stop.HasStopSignal || stop.CounterChanged(observed) || audit.ElapsedMilliseconds >= 1000) {
            var next = stop.Read(0);
            if (next == null && stop.HasStopSignal) next = stop.ReadNotice(observed.Generation, observed.ResumeGeneration);
            if (next == null) next = stop.Read(25);
            if (next != null) {
              audit.Restart();
              if (next.Generation != observed.Generation || next.ResumeGeneration != observed.ResumeGeneration ||
                  next.ExplicitOnly != observed.ExplicitOnly || next.Latched != observed.Latched)
                pipe.Emit(new { kind = "state", state = next.Snapshot() });
              observed = next;
            }
          }
          // The manual-reset signal stays set while latched. Waiting on it
          // in that state would spin. Continue polling for resume and a new
          // stop generation, and always wake on local commands or disconnect.
          if (observed.Latched) pipe.Wait(15);
          else WaitHandle.WaitAny(events, 15);
        }
      }
    }
  }

  internal sealed class DesktopWorker : IDisposable {
    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
    struct StartupInfo {
      internal int Size;
      internal string Reserved, Desktop, Title;
      internal uint X, Y, Width, Height, Columns, Rows, Fill, Flags;
      internal ushort Show, ReservedSize;
      internal IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { internal IntPtr Process, Thread; internal uint Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
      internal long ProcessTime, JobTime;
      internal uint Flags;
      internal UIntPtr MinWorkingSet, MaxWorkingSet;
      internal uint ActiveProcesses;
      internal UIntPtr Affinity;
      internal uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
      internal BasicLimits Basic;
      internal ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
      internal UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref JobLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string executable, System.Text.StringBuilder command, IntPtr processAttrs, IntPtr threadAttrs,
      bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfo info, out ProcessInfo process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);

    static IntPtr Handle(System.IO.Pipes.AnonymousPipeServerStream pipe) {
      return new IntPtr(Int64.Parse(pipe.GetClientHandleAsString(), System.Globalization.CultureInfo.InvariantCulture));
    }
    static System.IO.Pipes.AnonymousPipeServerStream Pipe(System.IO.Pipes.PipeDirection direction) {
      return new System.IO.Pipes.AnonymousPipeServerStream(direction, HandleInheritability.Inheritable);
    }
    static string Quote(string path) { return "\"" + path + "\""; }
    static Exception NativeError(string operation) {
      return new IOException(operation, new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()));
    }

    readonly StreamWriter input;
    readonly StreamReader output, errors;
    readonly IntPtr job, process;
    bool ready, disposed;
    int requestId;
    internal readonly ProcessIdentity Identity;
    internal string Journal;
    internal bool Attached, Background, Prepared, InputHeld;
    internal bool Exited { get { return WaitForSingleObject(process, 0) == 0; } }

    internal DesktopWorker(string executable, string script, string desktop, bool background, string fixture, bool stateProbe = false, string probeHost = null) {
      Background = background;
      var stdin = Pipe(System.IO.Pipes.PipeDirection.Out);
      var stdout = Pipe(System.IO.Pipes.PipeDirection.In);
      var stderr = Pipe(System.IO.Pipes.PipeDirection.In);
      ProcessInfo child = new ProcessInfo();
      bool success = false;
      try {
        job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw NativeError("Create desktop worker Job");
        // KILL_ON_JOB_CLOSE and BREAKAWAY_OK preserve explicit app launch.
        var limits = new JobLimits { Basic=new BasicLimits { Flags = 0x2800 } };
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))))
          throw NativeError("Configure desktop worker Job");
        string args = Quote(executable) + " -NoLogo -NoProfile -NonInteractive -Sta -ExecutionPolicy Bypass -File " +
          Quote(script) + " -Persistent" + (stateProbe ? " -StateProbe" : " -Arbitrated") + (background ? " -ManagedBackground" : "") +
          (fixture == null ? "" : " -ArbitrationFixture " + fixture);
        if (stateProbe && fixture == null && probeHost != null) {
          executable = probeHost;
          args = Quote(executable) + " -Role input-state";
        }
        var startup = new StartupInfo {
          Size=Marshal.SizeOf(typeof(StartupInfo)), Desktop=desktop, Flags=0x100,
          Input=Handle(stdin), Output=Handle(stdout), Error=Handle(stderr)
        };
        // Start suspended, assign to a non-inherited Job, then let the worker run.
        if (!CreateProcess(executable, new System.Text.StringBuilder(args), IntPtr.Zero, IntPtr.Zero, true, 0x08000004,
            IntPtr.Zero, Environment.CurrentDirectory, ref startup, out child))
          throw NativeError("Start suspended desktop worker");
        process = child.Process;
        if (!AssignProcessToJobObject(job, process)) throw NativeError("Assign desktop worker to Job");
        Identity = ProcessIdentity.Get((int)child.Pid);
        stdin.DisposeLocalCopyOfClientHandle();
        stdout.DisposeLocalCopyOfClientHandle();
        stderr.DisposeLocalCopyOfClientHandle();
        input = new StreamWriter(stdin, new System.Text.UTF8Encoding(false)) { AutoFlush = true };
        output = new StreamReader(stdout, System.Text.Encoding.UTF8);
        errors = new StreamReader(stderr, System.Text.Encoding.UTF8);
        if (ResumeThread(child.Thread) == UInt32.MaxValue) throw NativeError("Resume desktop worker");
        new Thread(() => {
          try {
            string line;
            while ((line = errors.ReadLine()) != null) Console.Error.WriteLine("[wcu-worker] " + line);
          } catch (IOException) {} catch (ObjectDisposedException) {}
        }) { IsBackground = true, Name = "WCU desktop worker diagnostics" }.Start();
        success = true;
      } finally {
        if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
        if (!success) {
          if (child.Process != IntPtr.Zero) {
            TerminateProcess(child.Process, 1);
            WaitForSingleObject(child.Process, 2000);
            CloseHandle(child.Process);
          }
          if (job != IntPtr.Zero) CloseHandle(job);
          stdin.Dispose(); stdout.Dispose(); stderr.Dispose();
        }
      }
    }

    internal Dictionary<string,object> Exchange(Dictionary<string,object> packet) {
      var json = new CommandJson();
      if (!ready) {
        var hello = json.Deserialize<Dictionary<string,object>>(output.ReadLine() ?? "{}");
        if (SessionFiles.Get(hello, "type", "") != "ready" || SessionFiles.Get(hello, "protocol", 0) != 1 ||
            SessionFiles.Get(hello, "pid", 0) != Identity.Pid) throw new IOException("COMPUTER_USE_BACKEND_PROTOCOL_MISMATCH");
        ready = true;
      }
      int id = ++requestId;
      packet["id"] = id;
      input.WriteLine(json.Serialize(packet));
      string line = output.ReadLine();
      if (line == null) throw new IOException("COMPUTER_USE_BACKEND_DISCONNECTED");
      var response = json.Deserialize<Dictionary<string,object>>(line);
      if (SessionFiles.Get(response, "id", 0) != id || !response.ContainsKey("ok"))
        throw new IOException("COMPUTER_USE_BACKEND_PROTOCOL_ERROR");
      return response;
    }

    internal void Terminate() {
      if (!Exited && !TerminateJobObject(job, 1) && !Exited) throw NativeError("Stop desktop worker Job");
    }

    public void Dispose() {
      if (disposed) return;
      disposed = true;
      CloseHandle(job);
      WaitForSingleObject(process, 2000);
      try { input.Dispose(); } catch (IOException) {}
      output.Dispose(); errors.Dispose();
      CloseHandle(process);
    }
  }

  internal sealed class ProcessIdentity {
    internal readonly int Pid;
    internal readonly string Started;
    ProcessIdentity(int pid, string started) { Pid = pid; Started = started; }

    internal static ProcessIdentity Get(int pid) {
      using (var process = System.Diagnostics.Process.GetProcessById(pid))
        return new ProcessIdentity(pid, process.StartTime.ToFileTimeUtc().ToString(System.Globalization.CultureInfo.InvariantCulture));
    }

    internal object Record() { return new { pid = Pid, started = Started }; }

    internal static bool Alive(object record) {
      var owner = (Dictionary<string,object>)record;
      int pid = SessionFiles.Get(owner, "pid", 0);
      if (pid <= 0) throw new IOException("Invalid desktop process identity");
      try {
        using (var process = System.Diagnostics.Process.GetProcessById(pid)) {
          return !process.HasExited && process.StartTime.ToFileTimeUtc().ToString(System.Globalization.CultureInfo.InvariantCulture) ==
            SessionFiles.Get(owner, "started", "");
        }
      } catch (ArgumentException) { return false; }
      catch (InvalidOperationException) { return false; }
      catch (System.ComponentModel.Win32Exception e) { return e.NativeErrorCode != 87 && e.NativeErrorCode != 1168; }
    }
  }

  internal sealed class DesktopCoordinator : IDisposable {
    const string Busy = "COMPUTER_USE_BUSY";
    const string Timeout = "COMPUTER_USE_DESKTOP_LOCK_TIMEOUT";
    const string Cancelled = "COMPUTER_USE_CANCELLED";
    const string Stopped = "COMPUTER_USE_STOPPED_BY_USER";
    const string Interrupted = "COMPUTER_USE_PREVIOUS_INPUT_INTERRUPTED";
    readonly string root, file, fixture, executable, script, oldInputName;
    readonly Mutex desktop, admission;
    readonly StopLedger stop;
    readonly ControlPipe pipe = new ControlPipe();
    readonly ProcessIdentity identity = ProcessIdentity.Get(System.Diagnostics.Process.GetCurrentProcess().Id);
    readonly Action<string> recover;
    readonly string probeHost;
    readonly Dictionary<string,DesktopWorker> workers = new Dictionary<string,DesktopWorker>();
    readonly Dictionary<string,Dictionary<string,object>> waiting = new Dictionary<string,Dictionary<string,object>>();
    Dictionary<string,object> active, prepare;
    EventWaitHandle cancel;
    DesktopWorker inFlight;
    System.Threading.Tasks.Task<Dictionary<string,object>> task;
    DesktopWorker probeWorker;
    System.Threading.Tasks.Task<Dictionary<string,object>> probeTask;
    int probeId;
    long probeUntil;
    int callId, releaseId;
    long cancelledAt, watchdog;
    string cancelReason;
    bool cleaning, needsRecovery, suspending;
    StopState stopState;

    internal DesktopCoordinator(string root, string fixture, string executable, string script, Action<string> recover, string probeHost) {
      this.probeHost = probeHost;
      this.root = root; this.fixture = String.IsNullOrEmpty(fixture) ? null : fixture;
      this.executable = executable; this.script = script; this.recover = recover;
      string desktopName = this.fixture == null ? "Local\\WCU-Desktop-Lease-v1-" + SessionFiles.Sid : "Local\\WCU-Test-Desktop-" + fixture;
      oldInputName = this.fixture == null ? "Local\\WCU-Input-v1-" + SessionFiles.Sid : "Local\\WCU-Test-Input-" + fixture;
      file = Path.Combine(root, "desktop-lease.json");
      desktop = new Mutex(false, desktopName);
      admission = new Mutex(false, desktopName + "-admission");
      stop = new StopLedger(NativeControl.StopGroup(fixture), root);
    }

    static string Text(Dictionary<string,object> map, string key) { return SessionFiles.Get(map, key, ""); }
    static long Number(Dictionary<string,object> map, string key) { return SessionFiles.Get(map, key, 0L); }
    static bool Flag(Dictionary<string,object> map, string key) { return SessionFiles.Get(map, key, false); }
    static Dictionary<string,object> Map(Dictionary<string,object> map, string key) {
      object value;
      return map.TryGetValue(key, out value) ? value as Dictionary<string,object> : null;
    }
    static List<Dictionary<string,object>> Entries(Dictionary<string,object> state, string key) {
      var result = new List<Dictionary<string,object>>();
      object value;
      if (state.TryGetValue(key, out value))
        foreach (object entry in (System.Collections.IEnumerable)value) result.Add((Dictionary<string,object>)entry);
      return result;
    }
    static bool WriteMode(Dictionary<string,object> entry) { return entry != null && Text(entry,"mode") != "read" && Text(entry,"mode") != "approval"; }
    static bool Exclusive(Dictionary<string,object> entry) { return entry != null && Text(entry,"mode") == "batch"; }

    T State<T>(Func<Dictionary<string,object>,T> action) {
      if (!SessionFiles.TryLock(admission, 1000)) throw new IOException(Busy + ": Desktop admission is busy");
      try {
        var state = SessionFiles.Read(file) ?? new Dictionary<string,object> { {"schemaVersion", 1} };
        if (Number(state, "schemaVersion") != 1) throw new IOException("Unsupported desktop lease ledger");
        return action(state);
      } finally { admission.ReleaseMutex(); }
    }

    Dictionary<string,object> FindEligible(Dictionary<string,object> state, List<Dictionary<string,object>> queue) {
      if (Map(state, "consent") == null) {
        var approval = queue.Find(entry => Text(entry, "mode") == "approval");
        if (approval != null) return approval;
      }
      var batch = Map(state,"batch");
      return queue.Find(entry => Text(entry,"mode") != "approval" &&
        (batch == null || Text(entry,"ticket") == Text(batch,"ticket")));
    }

    delegate bool ConsentWindowCallback(IntPtr window, IntPtr data);
    [DllImport("user32.dll")] static extern bool EnumWindows(ConsentWindowCallback callback, IntPtr data);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);

    const int BrowserConsentCloseMs = 3000;

    // A window-modal prompt disables its browser parent. Owned windows
    // alone (DevTools, picture-in-picture, menus) are not consent evidence.
    string BrowserConsentWindows(long pid) {
      if (fixture != null) {
        try { return File.ReadAllText(Path.Combine(root, "consent-windows.txt")); }
        catch (FileNotFoundException) { return ""; }
      }
      var windows = new List<long>();
      bool enumerated = EnumWindows((window, unused) => {
        uint owner;
        GetWindowThreadProcessId(window, out owner);
        if (owner == pid && IsWindowVisible(window) && !IsWindowEnabled(window)) windows.Add(window.ToInt64());
        return true;
      }, IntPtr.Zero);
      if (!enumerated) return null;
      windows.Sort();
      return String.Join(",", windows);
    }

    void RecoverConsentInput(Dictionary<string,object> consent) {
      if (!Flag(consent, "holdsInput") || ProcessIdentity.Alive(consent["target"])) return;
      using (var oldInput = new Mutex(false, oldInputName)) {
        if (SessionFiles.TryLock(oldInput, 0)) oldInput.ReleaseMutex();
      }
    }

    bool Prune(Dictionary<string,object> state, List<Dictionary<string,object>> queue, long now) {
      var consent = Map(state, "consent");
      bool changed = queue.RemoveAll(entry => Number(entry,"queueUntil") <= now || !ProcessIdentity.Alive(entry["owner"])) > 0;
      var batch = Map(state,"batch");
      if (batch != null && (Number(batch,"deadline") <= now || !ProcessIdentity.Alive(batch["owner"]))) {
        state.Remove("batch");
        changed = true;
      }
      if (consent != null) {
        bool exited = !ProcessIdentity.Alive(consent["target"]);
        bool closed = false;
        if (!exited && Flag(consent, "browser") &&
            (Text(consent, "phase") == "closing" || Number(consent,"deadline") <= now || !ProcessIdentity.Alive(consent["owner"]))) {
          long closingAt = Number(consent, "closingAt");
          if (closingAt == 0) {
            closingAt = Math.Min(now, Number(consent, "deadline"));
            consent["closingAt"] = closingAt;
            changed = true;
          }
          {
            long since = Number(consent, "quietSince");
            string visible = BrowserConsentWindows(Number(Map(consent, "target"), "pid"));
            var baseline = new HashSet<string>(Text(consent, "baseline").Split(','));
            bool quiet = visible != null && (visible.Length == 0 || baseline.IsSupersetOf(visible.Split(',')));
            if (quiet != (since != 0)) {
              consent["quietSince"] = quiet ? now : 0L;
              changed = true;
            }
            closed = quiet && since > 0 && now - since >= 1000;
          }
        }
        if (exited || closed) {
          RecoverConsentInput(consent);
          state.Remove("consent");
          changed = true;
        }
      }
      return changed;
    }

    void SaveQueue(Dictionary<string,object> state, List<Dictionary<string,object>> queue) {
      state["queue"] = queue;
      SessionFiles.Save(file, state);
    }

    void Reply(int id, object result) { if (!pipe.Disconnected && id != 0) pipe.Emit(new { id, ok=true, result }); }
    void Error(int id, string error) { if (!pipe.Disconnected && id != 0) pipe.Emit(new { id, ok=false, error }); }

    void CheckStop(long generation) {
      var state = stop.Read(1000);
      if (state == null || state.Latched || stop.HasStopSignal || state.Generation != generation)
        throw new InvalidOperationException(Stopped);
      // Admission can observe a resume newer than the loop's initial poll.
      stopState = state;
    }

    void Admit(int id, Dictionary<string,object> request) {
      string key = Guid.ParseExact(Text(request, "ticket"), "N").ToString("N");
      string mode = Text(request, "mode");
      if (mode != "read" && mode != "write" && mode != "batch" && mode != "approval") throw new ArgumentException("Invalid desktop mode");
      CheckStop(Number(request,"stopGeneration"));
      long now = SessionFiles.Now();
      var ticket = State(state => {
        var queue = Entries(state,"queue");
        if (Prune(state, queue, now)) SaveQueue(state, queue);
        var owner = Map(state, "active");
        var batch = Map(state, "batch");
        bool resume = Flag(request,"resume");
        bool ownsBatch = batch != null && Text(batch,"ticket") == key && Text(Map(batch,"owner"),"started") == identity.Started &&
          Number(Map(batch,"owner"),"pid") == identity.Pid;
        if (resume && !ownsBatch) throw new InvalidOperationException("COMPUTER_USE_DESKTOP_LEASE_EXPIRED");
        bool liveOwner = owner != null && ProcessIdentity.Alive(owner["owner"]);
        bool immediate = Flag(request,"immediate");
        bool otherWrite = (liveOwner && WriteMode(owner)) || queue.Exists(WriteMode);
        bool approval = mode == "approval";
        bool conflict = !approval && !resume && (batch != null || (liveOwner && Exclusive(owner)) || queue.Exists(Exclusive) ||
          (mode != "read" && otherWrite) ||
          (immediate && (liveOwner || FindEligible(state, queue) != null)) ||
          (mode != "read" && Map(state,"consent") != null));
        int count = queue.FindAll(item => (Text(item,"mode") == "approval") == approval).Count;
        int maxWaiters = (int)Math.Max(0, Math.Min(32, Number(request, "maxWaiters")));
        bool waited = resume || liveOwner || FindEligible(state, queue) != null || (approval && Map(state,"consent") != null);
        if (conflict || count >= (approval ? 8 : maxWaiters) && (waited || count != 0))
          throw new InvalidOperationException(Busy);
        var entry = new Dictionary<string,object> {
          {"ticket", key}, {"owner", identity.Record()}, {"mode", mode}, {"request", id},
          {"stopGeneration", Number(request,"stopGeneration")}, {"writeGeneration", Number(state,"writeGeneration")},
          {"deadline", Number(request,"deadline")}, {"queueUntil", Math.Min(Number(request,"deadline"), Number(request,"queueUntil"))},
          {"waited", waited}, {"immediate", immediate}
        };
        queue.Add(entry);
        SaveQueue(state, queue);
        return entry;
      });
      waiting.Add(key, ticket);
      if (Flag(ticket,"waited") && !pipe.Disconnected) pipe.Emit(new { kind="waiting", ticket=key });
      if (Flag(ticket,"immediate")) {
        TryGrant(ticket);
        if (waiting.ContainsKey(key)) Withdraw(ticket, Busy);
      }
    }

    void Withdraw(Dictionary<string,object> ticket, string reason) {
      string key = Text(ticket, "ticket");
      State(state => {
        var queue = Entries(state,"queue");
        if (queue.RemoveAll(value => Text(value,"ticket") == key) > 0) SaveQueue(state, queue);
        return true;
      });
      waiting.Remove(key);
      Error((int)Number(ticket,"request"), reason);
    }

    bool Recover(Dictionary<string,object> previous, bool abandoned) {
      if (previous == null && !abandoned) return true;
      if (previous != null && ProcessIdentity.Alive(previous["owner"])) return false;
      var dead = previous == null ? new List<Dictionary<string,object>>() : Entries(previous,"workers");
      if (dead.Exists(worker => ProcessIdentity.Alive(worker["identity"]))) return false;
      bool interrupted = abandoned && previous == null || previous != null && Flag(previous,"mightWrite") && Text(previous,"phase") != "committed";
      if (interrupted) {
        using (var oldInput = new Mutex(false, oldInputName)) {
          if (!SessionFiles.TryLock(oldInput, 0)) return false;
          try {
            foreach (var worker in dead) if (!Flag(worker,"background") || fixture != null)
              recover(Path.Combine(root, Path.GetFileName(Text(worker,"journal"))));
          } finally { oldInput.ReleaseMutex(); }
        }
      }
      State(state => {
        state.Remove("active");
        if (interrupted) state["interrupted"] = true;
        SessionFiles.Save(file, state);
        return true;
      });
      return true;
    }

    // Broker startup reconciles a dead owner before publishing its ready
    // descriptor. A live direct-mode owner still keeps the same native lease.
    bool RecoverBeforeReady() {
      var previous = State(state => Map(state, "active"));
      if (previous != null && ProcessIdentity.Alive(previous["owner"])) return true;
      bool abandoned = false;
      try { if (!desktop.WaitOne(0)) return previous == null; }
      catch (AbandonedMutexException) { abandoned = true; }
      try {
        recover(null);
        return Recover(State(state => Map(state, "active")), abandoned);
      } finally { desktop.ReleaseMutex(); }
    }

    void TryGrant(Dictionary<string,object> ticket) {
      if (active != null) return;
      string key = Text(ticket,"ticket");
      bool first = State(state => {
        var queue = Entries(state,"queue");
        if (Prune(state, queue, SessionFiles.Now())) SaveQueue(state, queue);
        var head = FindEligible(state, queue);
        return head != null && Text(head,"ticket") == key;
      });
      if (!first) return;
      bool abandoned = false;
      try { if (!desktop.WaitOne(0)) { ticket["waited"] = true; return; } }
      catch (AbandonedMutexException) { abandoned = true; }
      bool granted = false;
      try {
        if (!Recover(State(state => Map(state,"active")), abandoned)) { ticket["waited"] = true; return; }
        var currentStop = stop.Read(0);
        if (currentStop == null || currentStop.Latched || stop.HasStopSignal || currentStop.Generation != Number(ticket,"stopGeneration")) return;
        string eventName = "Local\\WCU-Txn-" + (fixture ?? SessionFiles.Sid) + "-" + key;
        var lease = State(data => {
          var queue = Entries(data,"queue");
          var head = FindEligible(data, queue);
          if (head == null || Text(head,"ticket") != key || Number(ticket,"queueUntil") <= SessionFiles.Now()) return null;
          if (WriteMode(ticket) && Flag(data,"interrupted")) {
            data["interrupted"] = false;
            queue.Remove(head);
            SaveQueue(data, queue);
            waiting.Remove(key);
            Error((int)Number(ticket,"request"), Interrupted);
            return null;
          }
          bool delayed = Flag(ticket,"waited") || Number(ticket,"writeGeneration") != Number(data,"writeGeneration");
          long generation = checked(Number(data,"leaseGeneration") + 1);
          var reservation = new Dictionary<string,object>(ticket) {
            {"generation", generation}, {"cancelEvent", eventName}, {"phase", "reserved"},
            {"dispatchGeneration", Number(data,"writeGeneration")}, {"needsValidation", delayed && WriteMode(ticket)}
          };
          data["leaseGeneration"] = generation;
          data["active"] = reservation;
          if (Exclusive(reservation)) data.Remove("batch");
          queue.Remove(head);
          SaveQueue(data, queue);
          return reservation;
        });
        if (lease == null) return;
        cancel = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
        active = lease;
        waiting.Remove(key);
        granted = true;
        if (!pipe.Disconnected) pipe.Emit(new {kind="lease", phase="acquired", ticket=key, mode=Text(active,"mode"), generation=Number(active,"generation")});
        Reply((int)Number(ticket,"request"), new {
          ticket=key, generation=Number(active,"generation"), cancelEvent=eventName,
          owner=identity.Record(), stopGeneration=Number(active,"stopGeneration"),
          observedWriteGeneration=Number(active,"writeGeneration"), writeGeneration=Number(active,"dispatchGeneration"),
          needsValidation=Flag(active,"needsValidation")
        });
      } finally { if (!granted) desktop.ReleaseMutex(); }
    }
    void PersistActive(bool write = false) {
      State(state => {
        if (write) {
          if (Flag(state,"interrupted")) {
            state["interrupted"] = false;
            SessionFiles.Save(file, state);
            throw new InvalidOperationException(Interrupted);
          }
          long next = checked(Number(state,"writeGeneration") + 1);
          state["writeGeneration"] = next;
          active["dispatchGeneration"] = next;
          active["mightWrite"] = true;
          active["phase"] = "possiblyDispatched";
        }
        var records = new List<object>();
        foreach (var worker in workers.Values)
          if (worker.Attached) records.Add(new { identity=worker.Identity.Record(), journal=Path.GetFileName(worker.Journal), background=worker.Background });
        active["workers"] = records;
        state["active"] = active;
        SessionFiles.Save(file,state);
        return true;
      });
    }

    DesktopWorker Worker(Dictionary<string,object> command) {
      string name = Text(command,"desktopName");
      bool alreadyHidden = Environment.GetEnvironmentVariable("WCU_BACKGROUND_DESKTOP") == "1";
      bool background = Flag(command,"background") || alreadyHidden;
      if (name.Length > 0 && (!background || !System.Text.RegularExpressions.Regex.IsMatch(name, "^Wincu-[0-9a-f]{32}$")))
        throw new ArgumentException("Invalid hidden desktop name");
      if (background && name.Length == 0 && !alreadyHidden && fixture == null)
        throw new ArgumentException("WCU_BACKGROUND_DESKTOP_WINDOW_UNAVAILABLE: A hidden desktop name is required");
      string slot = background ? "hidden:" + name : "current";
      DesktopWorker worker;
      if (workers.TryGetValue(slot, out worker) && worker.Exited) {
        if (worker.Attached) {
          needsRecovery = true;
          Cancel(Interrupted);
          throw new IOException(Interrupted);
        }
        worker.Dispose(); workers.Remove(slot); worker = null;
      }
      if (worker == null) {
        if (workers.Count >= 4) {
          string stale = null;
          foreach (var pair in workers) if (!pair.Value.Attached) { stale = pair.Key; break; }
          if (stale == null) throw new InvalidOperationException(Busy);
          workers[stale].Dispose(); workers.Remove(stale);
        }
        worker = new DesktopWorker(executable, script, name.Length == 0 || fixture != null ? null : "WinSta0\\" + name, background, fixture);
        workers.Add(slot, worker);
      }
      if (!worker.Attached) {
        worker.Journal = Path.Combine(root, worker.Identity.Pid + "-" + worker.Identity.Started + "-" + Number(active,"generation") + ".json");
        worker.Attached = true;
        worker.Prepared = false; worker.InputHeld = false;
        PersistActive();
      }
      return worker;
    }

    static bool SideEffect(string action, Dictionary<string,object> args) {
      switch (action) {
        case "launch_app": case "click": case "double_click": case "move": case "drag": case "scroll":
        case "type_text": case "keypress": case "focus": case "invoke": case "set_value": case "activate_window":
        case "close_window": case "move_window": case "release_input": case "fixture_write": return true;
        default: return args != null && Flag(args,"activate");
      }
    }

    void VerifyActive(Dictionary<string,object> command) {
      if (active == null || Text(command,"ticket") != Text(active,"ticket") || cancelReason != null || cleaning)
        throw new InvalidOperationException(cancelReason ?? "COMPUTER_USE_DESKTOP_LEASE_EXPIRED");
    }

    void Dispatch(int id, Dictionary<string,object> command) {
      VerifyActive(command);
      if (task != null) throw new InvalidOperationException(Busy + ": Desktop transaction already has an operation");
      CheckStop(Number(active,"stopGeneration"));
      string action = Text(command,"action");
      bool write = SideEffect(action,Map(command,"args")) || Flag(command,"write");
      if (write && (Text(active,"mode") == "read" || Flag(active,"needsValidation") && !Flag(active,"validated")))
        throw new InvalidOperationException(Busy + ": Observe the desktop again before sending input");
      if (write && State(data => {
        var consent = Map(data,"consent");
        return consent != null && Text(consent,"ticket") != Text(active,"ticket");
      })) throw new InvalidOperationException(Busy + ": A native consent window is active");
      var worker = Worker(command);
      bool input = !worker.Background && (write || Text(active,"mode") == "batch" || Flag(command,"input"));
      string eventName = Text(active,"cancelEvent");
      callId = id;
      watchdog = Math.Min(Number(active,"deadline"), Number(command,"deadline"));
      inFlight = worker;
      if (worker.Prepared && (!input || worker.InputHeld)) {
        try { SendAction(command); }
        catch { inFlight = null; callId = 0; throw; }
        return;
      }
      prepare = command;
      command["preparedInput"] = input;
      // The fixed PowerShell loop takes and holds the legacy mutex itself.
      StartOperation(() => {
        return worker.Exchange(new Dictionary<string,object> {
          {"arbitration","prepare"}, {"event",eventName}, {"journal",worker.Journal},
          {"oldInput",input}, {"oldInputName",oldInputName}
        });
      });
    }

    void StartOperation(Func<Dictionary<string,object>> operation) {
      task = System.Threading.Tasks.Task.Factory.StartNew(operation);
      task.ContinueWith(_ => pipe.Wake());
    }

    void SendAction(Dictionary<string,object> command) {
      string action = Text(command,"action");
      if (action == "") {
        Reply(callId, new { value = new { ok=true }, worker=inFlight.Identity.Record(), writeGeneration=Number(active,"dispatchGeneration") });
        inFlight = null; callId = 0;
        return;
      }
      var args = Map(command,"args");
      if (SideEffect(action,args) || Flag(command,"write")) PersistActive(true);
      if (stop.HasStopSignal) throw new InvalidOperationException(Stopped);
      var worker = inFlight;
      StartOperation(() => worker.Exchange(new Dictionary<string,object> { {"action",action}, {"args",args} }));
    }

    void FinishOperation() {
      if (task == null || !task.IsCompleted) return;
      var done = task;
      task = null;
      if (done.IsFaulted) {
        needsRecovery = true;
        Cancel(done.Exception.GetBaseException().Message);
      }
      if (cleaning) {
        if (done.IsFaulted || !Flag(done.Result,"ok")) {
          needsRecovery = true;
          inFlight.Terminate();
        } else inFlight.Attached = false;
        inFlight = null;
        return;
      }
      if (prepare != null && !done.IsFaulted && cancelReason == null && Flag(done.Result,"ok")) {
        var command = prepare;
        prepare = null;
        inFlight.Prepared = true;
        inFlight.InputHeld = Flag(command,"preparedInput");
        try {
          CheckStop(Number(active,"stopGeneration"));
          SendAction(command);
          return;
        } catch (Exception e) { Error(callId,e.Message); inFlight = null; callId = 0; return; }
      }
      prepare = null;
      if (cancelReason != null) Error(callId, cancelReason);
      else Reply(callId, new { value=done.Result, worker=inFlight.Identity.Record(), writeGeneration=Number(active,"dispatchGeneration") });
      inFlight = null; callId = 0;
    }

    void Cancel(string reason) {
      if (active == null || cancelReason != null) return;
      cancelledAt = SessionFiles.Now();
      cancelReason = reason;
      cancel.Set();
    }

    void Cleanup() {
      if (task != null) return;
      if (!cleaning) {
        cleaning = true;
        active["phase"] = "cleaning";
        PersistActive();
      }
      foreach (var worker in workers.Values) {
        if (!worker.Attached) continue;
        if (worker.Exited) { needsRecovery = true; continue; }
        if (needsRecovery || cancelReason != null && SessionFiles.Now() - cancelledAt >= 2000) {
          worker.Terminate();
          return;
        }
        inFlight = worker;
        watchdog = SessionFiles.Now() + 2000;
        StartOperation(() => worker.Exchange(new Dictionary<string,object> {{"arbitration","finish"}}));
        return;
      }
      if (needsRecovery && Flag(active,"mightWrite")) {
        using (var oldInput = new Mutex(false, oldInputName)) {
          if (!SessionFiles.TryLock(oldInput, 0)) return;
          try { foreach (var worker in workers.Values) if (worker.Attached && (!worker.Background || fixture != null)) recover(worker.Journal); }
          finally { oldInput.ReleaseMutex(); }
        }
      }
      var retired = new List<string>();
      foreach (var entry in workers)
        if (entry.Value.Attached || entry.Value.Exited || cancelReason != null && entry.Value.Journal != null &&
            entry.Value.Journal.EndsWith("-" + Number(active,"generation") + ".json", StringComparison.Ordinal)) {
          if (!entry.Value.Exited) { entry.Value.Terminate(); return; }
          retired.Add(entry.Key);
        }
      foreach (string slot in retired) { workers[slot].Dispose(); workers.Remove(slot); }
      bool suspended = suspending && cancelReason == null;
      string suspensionError = suspending ? cancelReason : null;
      State(state => {
        active["phase"] = "committed";
        state["active"] = active;
        if (needsRecovery && Flag(active,"mightWrite")) state["interrupted"] = true;
        if (suspended) state["batch"] = new {
          ticket=Text(active,"ticket"), owner=identity.Record(), deadline=Number(active,"deadline")
        };
        SessionFiles.Save(file,state);
        state.Remove("active");
        SessionFiles.Save(file,state);
        return true;
      });
      cancel.Dispose();
      cancel = null;
      if (!pipe.Disconnected) pipe.Emit(new {
        kind="lease", phase=suspended ? "suspended" : "released", ticket=Text(active,"ticket"),
        mode=Text(active,"mode"), generation=Number(active,"generation"), cancelled=cancelReason != null
      });
      active = null;
      cancelReason = null; cleaning = false; needsRecovery = false; suspending = false;
      desktop.ReleaseMutex();
      if (suspensionError != null) Error(releaseId, suspensionError);
      else Reply(releaseId, new { released=true });
      releaseId = 0;
    }

    void Protect(int id, Dictionary<string,object> command) {
      VerifyActive(command);
      if (Text(active,"mode") != "approval") throw new InvalidOperationException(Busy);
      object target = Map(command,"target");
      long browserPid = Number(command, "browserPid");
      string baseline = "";
      if (browserPid > 0) {
        using (var browser = System.Diagnostics.Process.GetProcessById((int)browserPid)) {
          string app = Text(command, "browserApp");
          string executableName = browser.ProcessName.ToLowerInvariant();
          bool expectedBrowser = executableName == (app == "edge" ? "msedge" : app) || app == "chromium" && executableName == "chrome";
          if (fixture == null && (browser.SessionId != System.Diagnostics.Process.GetCurrentProcess().SessionId || !expectedBrowser))
            throw new InvalidOperationException("COMPUTER_USE_CONSENT_TARGET_LOST");
          var browserIdentity = ProcessIdentity.Get(browser.Id);
          target = new Dictionary<string,object> {{"pid", browserIdentity.Pid}, {"started", browserIdentity.Started}};
          baseline = BrowserConsentWindows(browserPid);
          if (baseline == null) throw new InvalidOperationException("COMPUTER_USE_CONSENT_TARGET_LOST");
        }
      }
      if (target == null || !ProcessIdentity.Alive(target)) throw new InvalidOperationException("COMPUTER_USE_CONSENT_TARGET_LOST");
      State(state => {
        if (Map(state,"consent") != null) throw new InvalidOperationException(Busy);
        state["consent"] = new { ticket=Text(active,"ticket"), attempt=Text(command,"attempt"), target, owner=identity.Record(),
          deadline=Number(active,"deadline"), phase="launching", holdsInput=Flag(command,"holdsInput"), browser=browserPid > 0, baseline };
        SessionFiles.Save(file,state);
        return true;
      });
      Reply(id, new { protectedWindow=true });
    }

    void Probe(int id) {
      if (probeTask != null) throw new InvalidOperationException(Busy + ": Desktop input probe is already active");
      if (probeWorker != null && probeWorker.Exited) { probeWorker.Dispose(); probeWorker = null; }
      if (probeWorker == null) probeWorker = new DesktopWorker(executable, script, null, false, fixture, true, probeHost);
      probeId = id;
      probeUntil = SessionFiles.Now() + 5000;
      var worker = probeWorker;
      probeTask = System.Threading.Tasks.Task.Factory.StartNew(() => worker.Exchange(new Dictionary<string,object> {{"action","input_state"}}));
      probeTask.ContinueWith(_ => pipe.Wake());
    }

    void FinishProbe(long now) {
      if (probeTask == null) return;
      if (!probeTask.IsCompleted) {
        if (now >= probeUntil) probeWorker.Terminate();
        return;
      }
      if (probeTask.IsFaulted) {
        Error(probeId, probeTask.Exception.GetBaseException().Message);
        probeWorker.Dispose(); probeWorker = null;
      } else if (!Flag(probeTask.Result,"ok")) Error(probeId, Text(probeTask.Result,"error"));
      else Reply(probeId, probeTask.Result);
      probeTask = null;
    }

    void Command(Dictionary<string,object> command) {
      int id = (int)Number(command,"id");
      try {
        switch (Text(command,"command")) {
          case "acquire": Admit(id,command); break;
          case "recover_before_ready":
            Reply(id, active != null || RecoverBeforeReady());
            break;
          case "probe_input": Probe(id); break;
          case "busy":
            Reply(id, State(state => {
              var owner = Map(state,"active");
              long now = SessionFiles.Now();
              var queued = Entries(state,"queue");
              if (Prune(state,queued,now)) SaveQueue(state,queued);
              var batch = Map(state,"batch");
              bool batchHeld = batch != null && Number(batch,"deadline") > now && ProcessIdentity.Alive(batch["owner"]);
              return new { busy=owner != null || FindEligible(state,queued) != null || batchHeld, queued=queued.Count,
                mode=owner == null ? (batchHeld ? "batch" : null) : Text(owner,"mode"),
                writeGeneration=Number(state,"writeGeneration"), pendingNativeConsent=Map(state,"consent") != null };
            }));
            break;
          case "dispatch": Dispatch(id,command); break;
          case "validate":
            VerifyActive(command);
            active["validated"] = true;
            Reply(id, new { validated=true });
            break;
          case "protect": Protect(id,command); break;
          case "consent_status":
            Reply(id, State(state => {
              var queue = Entries(state,"queue");
              if (Prune(state,queue,SessionFiles.Now())) SaveQueue(state,queue);
              return Map(state,"consent");
            }));
            break;
          case "consent_closing":
            Reply(id, State(state => {
              var consent = Map(state,"consent");
              if (consent == null || Text(consent,"ticket") != Text(command,"ticket") ||
                  Text(consent,"attempt") != Text(command,"attempt") || !Flag(consent,"browser"))
                return new { cleanupUntil=0L };
              long closingAt = Number(consent,"closingAt");
              if (closingAt == 0) closingAt = Math.Min(SessionFiles.Now(), Number(consent,"deadline"));
              consent["phase"] = "closing";
              consent["closingAt"] = closingAt;
              SessionFiles.Save(file,state);
              return new { cleanupUntil=closingAt + BrowserConsentCloseMs };
            }));
            break;
          case "consent_waiting":
            VerifyActive(command);
            State(state => {
              var consent = Map(state,"consent");
              if (consent == null || Text(consent,"ticket") != Text(active,"ticket") || Text(consent,"attempt") != Text(command,"attempt"))
                throw new InvalidOperationException("COMPUTER_USE_CONSENT_TARGET_LOST");
              consent["phase"] = "waiting";
              SessionFiles.Save(file,state);
              return true;
            });
            Reply(id, new { waiting=true });
            break;
          case "clear_consent":
            Reply(id, State(state => {
              var consent = Map(state,"consent");
              bool cleared = consent != null && Text(consent,"attempt") == Text(command,"attempt") &&
                Text(consent,"ticket") == Text(command,"ticket") &&
                !ProcessIdentity.Alive(consent["target"]);
              if (cleared) { RecoverConsentInput(consent); state.Remove("consent"); SessionFiles.Save(file,state); }
              return new { cleared };
            }));
            break;
          case "cancel":
            Dictionary<string,object> ticket;
            if (waiting.TryGetValue(Text(command,"ticket"), out ticket)) Withdraw(ticket, Cancelled);
            if (active != null && Text(active,"ticket") == Text(command,"ticket")) Cancel(Cancelled);
            State(state => {
              var batch = Map(state,"batch");
              if (batch != null && Text(batch,"ticket") == Text(command,"ticket")) {
                state.Remove("batch"); SessionFiles.Save(file,state);
              }
              return true;
            });
            Reply(id, new { cancelled=true });
            break;
          case "suspend_batch":
            VerifyActive(command);
            if (!Exclusive(active) || task != null) throw new InvalidOperationException(Busy);
            suspending = true;
            releaseId = id;
            // Cleanup runs before commands on the next loop. Wake it without waiting for the watchdog poll.
            pipe.Wake();
            break;
          case "release":
            if (active == null || Text(active,"ticket") != Text(command,"ticket")) Reply(id, new { released=false });
            else {
              releaseId = id;
              if (task != null && !cleaning) Cancel(Cancelled);
              pipe.Wake();
            }
            break;
          default: throw new ArgumentException("Unknown desktop control command");
        }
      } catch (Exception e) { Error(id,e.Message); }
    }

    void RunCoordinatorStep(Action step) {
      try { step(); }
      catch (IOException error) { Console.Error.WriteLine(error.Message); }
      catch (UnauthorizedAccessException error) { Console.Error.WriteLine(error.Message); }
    }

    internal void Run() {
      stopState = stop.Read(1000);
      if (stopState == null) throw new TimeoutException("COMPUTER_USE_STOP_LEDGER_BUSY");
      pipe.Emit(new { kind="ready", root, state=stopState.Snapshot(), owner=identity.Record(), legacyInputMutex=oldInputName });
      while (true) {
        var state = stop.Read(0);
        if (state != null) stopState = state;
        long now = SessionFiles.Now();
        RunCoordinatorStep(() => FinishProbe(now));
        bool allStop = stopState.Latched || stop.HasStopSignal;
        if (active != null) {
          if (allStop || stopState.Generation != Number(active,"stopGeneration")) Cancel(Stopped);
          else if (pipe.Disconnected || now >= Number(active,"deadline")) Cancel(Cancelled);
          if (task != null && !task.IsCompleted && (now >= watchdog || cancelReason != null && now - cancelledAt >= 2000)) {
            Cancel("COMPUTER_USE_BACKEND_TIMEOUT: Desktop worker did not complete within the dispatch deadline");
            needsRecovery = true;
            inFlight.Terminate();
          }
          RunCoordinatorStep(FinishOperation);
          if (cancelReason != null || releaseId != 0 || cleaning) RunCoordinatorStep(Cleanup);
        }
        string line;
        while (!pipe.Disconnected && pipe.Next(out line)) {
          try { Command(new CommandJson().Deserialize<Dictionary<string,object>>(line)); }
          catch (Exception e) { Console.Error.WriteLine(e.Message); }
        }
        // Recheck the signal after processing commands. A new stop always wins,
        // and a validated resume must not be withdrawn using a stale latch.
        allStop = stopState.Latched || stop.HasStopSignal;
        foreach (var entry in new List<Dictionary<string,object>>(waiting.Values)) {
          RunCoordinatorStep(() => {
            if (pipe.Disconnected) Withdraw(entry,Cancelled);
            else if (allStop || stopState.Generation != Number(entry,"stopGeneration")) Withdraw(entry,Stopped);
            else if (now >= Number(entry,"queueUntil")) Withdraw(entry,Timeout);
            else TryGrant(entry);
          });
        }
        if (pipe.Disconnected && active == null) break;
        pipe.Wait(active != null || waiting.Count > 0 || probeTask != null ? 10 : 30);
      }
    }

    public void Dispose() {
      foreach (var worker in workers.Values) worker.Dispose();
      if (probeWorker != null) probeWorker.Dispose();
      if (cancel != null) { cancel.Dispose(); desktop.ReleaseMutex(); }
      desktop.Dispose(); admission.Dispose(); stop.Dispose();
    }
  }

  // The words drawn here arrive with each command, in the client interface
  // language (mcp/overlay-strings.mjs). A missing key shows as itself.
  internal static class Words {
    static Dictionary<string,object> current = new Dictionary<string,object>();
    internal static void Use(object strings) { var table = strings as Dictionary<string,object>; if (table != null) current = table; }
    internal static string Get(string key) { object value; return current.TryGetValue(key, out value) && value is string ? (string)value : key; }
    internal static string Format(string key, params object[] values) {
      try { return String.Format(System.Globalization.CultureInfo.InvariantCulture, Get(key), values); }
      catch (FormatException) { return Get(key); }
    }
  }
  internal static class OverlayPreview {
    internal const int IndicatorMs = 1800, ProgressMs = 60000;

    internal static Rectangle ProgressBounds(Rectangle requested, string position, Rectangle primary, Rectangle[] workAreas) {
      if (position == "custom") {
        var title = new Rectangle(requested.X, requested.Y, requested.Width, Math.Min(requested.Height, 24));
        if (Array.Exists(workAreas, area => {
          var visible = Rectangle.Intersect(title, area);
          return visible.Width >= 48 && visible.Height >= 16;
        })) return requested;
        position = "top-right";
      }
      int width = Math.Min(requested.Width, primary.Width), height = Math.Min(requested.Height, primary.Height);
      int xMargin = Math.Min(20, (primary.Width - width) / 2), yMargin = Math.Min(20, primary.Height - height);
      int x = position.EndsWith("right") ? primary.Right - width - xMargin : primary.Left + xMargin;
      int y = position.StartsWith("bottom") ? primary.Bottom - height - yMargin : primary.Top + Math.Min(70, primary.Height - height);
      return new Rectangle(x, y, width, height);
    }
  }

  // Runs the takeover protocol with synthetic displays and time, before any
  // WinForms dispatcher, display enumeration or input hooks are initialized.
  internal static class OverlayFixture {
    internal static void Run() {
      var pipe = new ControlPipe();
      var parser = new CommandJson();
      var displays = new[] { new Rectangle(0, 0, 1280, 720) };
      var requested = new Rectangle(80, 80, 360, 240);
      string position = "top-right";
      object progress = null;
      long now = 0, indicatorUntil = 0, progressUntil = 0;
      int revision = 1;
      pipe.Emit(new { kind = "ready", hookActive = false, isolatedProgress = true, monitors = displays.Length,
        pid = System.Diagnostics.Process.GetCurrentProcess().Id });
      while (true) {
        string line;
        if (!pipe.Next(out line)) {
          if (pipe.Disconnected) return;
          pipe.Wait(50);
          continue;
        }
        object id = null;
        try {
          var command = parser.Deserialize<Dictionary<string,object>>(line);
          id = SessionFiles.Get(command, "id", 0);
          string action = SessionFiles.Get(command, "command", "");
          if (action == "close") { pipe.Emit(new { id, ok = true }); return; }
          if (action == "preview" && indicatorUntil != Int64.MaxValue) indicatorUntil = now + OverlayPreview.IndicatorMs;
          if (action == "begin") indicatorUntil = Int64.MaxValue;
          if (action == "end" || action == "pause" || action == "stop" ||
              (action == "preview_cancel" && indicatorUntil != Int64.MaxValue)) indicatorUntil = 0;
          if (action == "progress") {
            object value;
            var settings = command.TryGetValue("settings", out value) ? value as Dictionary<string,object> : null;
            if (settings != null) {
              position = SessionFiles.Get(settings, "progressOverlayPosition", "top-right");
              requested = new Rectangle(SessionFiles.Get(settings, "progressOverlayX", 80), SessionFiles.Get(settings, "progressOverlayY", 80),
                SessionFiles.Get(settings, "progressOverlayWidth", 360), SessionFiles.Get(settings, "progressOverlayHeight", 240));
            }
            if (SessionFiles.Get(command, "enabled", false)) {
              command.TryGetValue("progress", out progress);
              progressUntil = SessionFiles.Get(command, "preview", false) ? now + OverlayPreview.ProgressMs : Int64.MaxValue;
            } else if (progressUntil == Int64.MaxValue || (settings != null && !SessionFiles.Get(settings, "progressOverlayEnabled", true))) {
              progressUntil = 0;
            }
          }
          if (action == "test_advance") now += Math.Max(0, SessionFiles.Get(command, "milliseconds", 0));
          if (action == "test_displays") {
            var next = new List<Rectangle>();
            foreach (Dictionary<string,object> item in (System.Collections.IEnumerable)command["displays"]) {
              int width = SessionFiles.Get(item, "width", 0), height = SessionFiles.Get(item, "height", 0);
              if (width < 64 || height < 64 || width > 8192 || height > 8192) throw new ArgumentException("Invalid test display size");
              next.Add(new Rectangle(SessionFiles.Get(item, "left", 0), SessionFiles.Get(item, "top", 0), width, height));
            }
            if (next.Count == 0) throw new ArgumentException("Displays array required");
            if (!System.Linq.Enumerable.SequenceEqual(displays, next)) { displays = next.ToArray(); revision++; }
          }
          bool progressVisible = now < progressUntil;
          var bounds = OverlayPreview.ProgressBounds(requested, position, displays[0], displays);
          pipe.Emit(new { id, ok = true, isolatedProgress = true, composing = false, keyboardInstalls = 0, uiWindowCount = 0,
            indicatorVisible = now < indicatorUntil, progressVisible,
            progressContent = progressVisible ? parser.Serialize(progress) : null,
            progressBounds = progressVisible ? new { x = bounds.X, y = bounds.Y, width = bounds.Width, height = bounds.Height } : null,
            displayRevision = revision, displays = Array.ConvertAll(displays, r => new { left = r.Left, top = r.Top, width = r.Width, height = r.Height }) });
        } catch (Exception error) { pipe.Emit(new { id, ok = false, error = error.Message }); }
      }
    }
  }

  public static class Host {
    public static void Run(string eventName, bool testMode) {
      Run(eventName, testMode, null, null, false);
    }
    public static void Run(string eventName, bool testMode, string controlRoot, string stopGroup, bool explicitOnly) {
      try { Native.SetProcessDpiAwarenessContext(new IntPtr(-4)); Native.SetThreadDpiAwarenessContext(new IntPtr(-4)); } catch (EntryPointNotFoundException) { }
      Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
      Application.EnableVisualStyles();
      CursorSkin.Simulated = testMode;
      if (!testMode) {
        CursorSkin.RecoverLeftover();
        AppDomain.CurrentDomain.ProcessExit += delegate { CursorSkin.Restore(); };
        AppDomain.CurrentDomain.UnhandledException += delegate { CursorSkin.Restore(); };
      }
      try { using (var context = new Controller(eventName, testMode, controlRoot, stopGroup, explicitOnly)) Application.Run(context); }
      finally { CursorSkin.Restore(); }
    }
  }

  internal static class Native {
    internal delegate IntPtr Hook(int code, IntPtr message, IntPtr data);
    [StructLayout(LayoutKind.Sequential)] internal struct Key { public uint vk, scan, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] internal struct Point { public int x, y; public Point(int a,int b) {x=a;y=b;} }
    [StructLayout(LayoutKind.Sequential)] internal struct Size { public int cx, cy; public Size(int a,int b) {cx=a;cy=b;} }
    [StructLayout(LayoutKind.Sequential)] internal struct Rect { public int left,top,right,bottom; internal Rectangle Bounds { get { return Rectangle.FromLTRB(left,top,right,bottom); } } }
    [StructLayout(LayoutKind.Sequential)] internal struct MonitorInfo { public uint size; public Rect bounds,work; public uint flags; }
    internal delegate bool MonitorCallback(IntPtr monitor,IntPtr dc,IntPtr rectangle,IntPtr data);
    [StructLayout(LayoutKind.Sequential, Pack=1)] internal struct Blend { public byte op, flags, alpha, format; }
    [StructLayout(LayoutKind.Sequential)] internal struct IconInfo { public bool icon; public int hotX, hotY; public IntPtr mask, color; }
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool GetIconInfo(IntPtr icon, out IconInfo info);
    [DllImport("user32.dll")] internal static extern IntPtr LoadCursor(IntPtr instance, IntPtr name);
    [DllImport("user32.dll")] internal static extern uint GetDpiForSystem();
    [DllImport("user32.dll")] internal static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool SystemParametersInfo(uint action, uint param, out int value, uint ini);
    [DllImport("user32.dll")] internal static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", SetLastError=true)] internal static extern IntPtr SetWindowsHookEx(int id, Hook callback, IntPtr module, uint thread);
    [DllImport("user32.dll")] internal static extern bool UnhookWindowsHookEx(IntPtr hook);
    [DllImport("user32.dll")] internal static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr message, IntPtr data);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] internal static extern IntPtr GetModuleHandle(string name);
    [DllImport("user32.dll")] internal static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] internal static extern short GetAsyncKeyState(int vk);
    [DllImport("imm32.dll")] internal static extern IntPtr ImmGetDefaultIMEWnd(IntPtr window);
    [DllImport("user32.dll")] internal static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    // The input method of the window in front is open in native (non-Latin)
    // conversion mode: WM_IME_CONTROL to its thread's default IME window
    // (IMC_GETOPENSTATUS, IMC_GETCONVERSIONMODE). Null when it does not answer.
    internal static bool? ImeNative() {
      IntPtr front = GetForegroundWindow();
      if (front == IntPtr.Zero) return null;
      IntPtr ime = ImmGetDefaultIMEWnd(front);
      if (ime == IntPtr.Zero) return false;
      IntPtr open, mode;
      if (SendMessageTimeout(ime, 0x283, new IntPtr(5), IntPtr.Zero, 2, 100, out open) == IntPtr.Zero) return null;
      if (open == IntPtr.Zero) return false;
      if (SendMessageTimeout(ime, 0x283, new IntPtr(1), IntPtr.Zero, 2, 100, out mode) == IntPtr.Zero) return null;
      return (mode.ToInt64() & 1) != 0;
    }
    [DllImport("user32.dll",SetLastError=true)] internal static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] internal static extern IntPtr MonitorFromPoint(Point point, uint flags);
    [DllImport("user32.dll",SetLastError=true)] internal static extern bool EnumDisplayMonitors(IntPtr dc,IntPtr clip,MonitorCallback callback,IntPtr data);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)] internal static extern bool GetMonitorInfo(IntPtr monitor,ref MonitorInfo info);
    [DllImport("shcore.dll")] internal static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
    [DllImport("user32.dll")] internal static extern int GetWindowLong(IntPtr window, int index);
    [DllImport("user32.dll")] internal static extern int SetWindowLong(IntPtr window,int index,int value);
    [DllImport("user32.dll")] internal static extern bool SetWindowDisplayAffinity(IntPtr window, uint affinity);
    internal static bool ApplyDisplayAffinity(Form window, bool visible){if(window==null||!window.IsHandleCreated)return true;bool ok=SetWindowDisplayAffinity(window.Handle,visible?0u:0x11u);if(!ok&&!visible&&window.Visible)window.Hide();return ok;}
    [DllImport("dwmapi.dll")] internal static extern int DwmFlush();
    [DllImport("user32.dll")] internal static extern bool GetWindowDisplayAffinity(IntPtr window, out uint affinity);
    [DllImport("user32.dll")] internal static extern bool SetWindowPos(IntPtr window,IntPtr after,int x,int y,int width,int height,uint flags);
    [StructLayout(LayoutKind.Sequential)] internal struct ScrollInfo {public uint size,mask;public int minimum,maximum;public uint page;public int position,track;}
    [StructLayout(LayoutKind.Sequential,Pack=4)] internal struct ParagraphFormat {
      public uint size,mask;public short numbering,reserved;public int startIndent,rightIndent,offset;public short alignment,tabCount;
      [MarshalAs(UnmanagedType.ByValArray,SizeConst=32)] public int[] tabs;
      public int spaceBefore,spaceAfter,lineSpacing;public short style;public byte lineRule,outline;
      public short shadingWeight,shadingStyle,numberingStart,numberingStyle,numberingTab,borderSpace,borderWidth,borders;
    }
    [DllImport("user32.dll")] internal static extern bool GetScrollInfo(IntPtr window,int bar,ref ScrollInfo info);
    [DllImport("user32.dll")] internal static extern IntPtr SendMessage(IntPtr window,uint message,IntPtr wParam,IntPtr lParam);
    [DllImport("user32.dll",EntryPoint="SendMessageW")] internal static extern IntPtr SendPointMessage(IntPtr window,uint message,IntPtr wParam,ref Point point);
    [DllImport("user32.dll",EntryPoint="SendMessageW")] internal static extern IntPtr SendParagraphMessage(IntPtr window,uint message,IntPtr wParam,ref ParagraphFormat format);
    [DllImport("user32.dll")] internal static extern bool PrintWindow(IntPtr window,IntPtr dc,uint flags);
    [DllImport("user32.dll")] internal static extern IntPtr GetDC(IntPtr window);
    [DllImport("user32.dll")] internal static extern int ReleaseDC(IntPtr window, IntPtr dc);
    [DllImport("gdi32.dll")] internal static extern IntPtr CreateCompatibleDC(IntPtr dc);
    [DllImport("gdi32.dll")] internal static extern IntPtr SelectObject(IntPtr dc, IntPtr value);
    [DllImport("gdi32.dll")] internal static extern bool DeleteObject(IntPtr value);
    [DllImport("gdi32.dll")] internal static extern bool DeleteDC(IntPtr dc);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr screenDc, ref Point destination, ref Size size, IntPtr sourceDc, ref Point source, uint key, ref Blend blend, uint flags);
    // Only the window's opacity changes: no new surface, position or size.
    [DllImport("user32.dll", EntryPoint="UpdateLayeredWindow", SetLastError=true)] internal static extern bool UpdateLayeredOpacity(IntPtr hwnd, IntPtr screenDc, IntPtr destination, IntPtr size, IntPtr sourceDc, IntPtr source, uint key, ref Blend blend, uint flags);
    [DllImport("user32.dll", SetLastError=true)] internal static extern bool SetSystemCursor(IntPtr cursor, uint id);
    [DllImport("user32.dll")] internal static extern IntPtr CopyIcon(IntPtr icon);
    [DllImport("user32.dll", SetLastError=true)] internal static extern IntPtr CreateIconIndirect(ref IconInfo info);
    [DllImport("user32.dll")] internal static extern bool DestroyIcon(IntPtr icon);
    [DllImport("user32.dll", EntryPoint="SystemParametersInfoW", SetLastError=true)] internal static extern bool SystemParametersInfoPointer(uint action, uint param, IntPtr value, uint ini);
    [StructLayout(LayoutKind.Sequential)] internal struct Msg { public IntPtr window; public uint message; public IntPtr wParam, lParam; public uint time; public Point point; public uint extra; }
    [DllImport("user32.dll")] internal static extern int GetMessage(out Msg message, IntPtr window, uint first, uint last);
    [DllImport("user32.dll")] internal static extern bool PeekMessage(out Msg message, IntPtr window, uint first, uint last, uint remove);
    [DllImport("user32.dll")] internal static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll")] internal static extern uint GetCurrentThreadId();
    internal static Rectangle[] ActiveDisplays(bool workAreas = false) {
      var result=new List<Rectangle>();
      if(!EnumDisplayMonitors(IntPtr.Zero,IntPtr.Zero,delegate(IntPtr monitor,IntPtr dc,IntPtr rect,IntPtr data){
        var info=new MonitorInfo {size=(uint)Marshal.SizeOf(typeof(MonitorInfo))};
        if(GetMonitorInfo(monitor,ref info)&&info.bounds.right>info.bounds.left&&info.bounds.bottom>info.bounds.top)result.Add(workAreas ? info.work.Bounds : info.bounds.Bounds);
        return true;
      },IntPtr.Zero))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not enumerate active displays");
      result.Sort(delegate(Rectangle a,Rectangle b){int x=a.Left.CompareTo(b.Left);return x!=0?x:a.Top.CompareTo(b.Top);});
      return result.ToArray();
    }
    internal static Rectangle DisplayFromPoint(Point point) {
      var info=new MonitorInfo {size=(uint)Marshal.SizeOf(typeof(MonitorInfo))};
      if(!GetMonitorInfo(MonitorFromPoint(point,2),ref info))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not locate pointer display");
      return info.bounds.Bounds;
    }
    internal static string DisplayIdentity(Rectangle bounds) {
      IntPtr monitor=MonitorFromPoint(new Point(bounds.Left+bounds.Width/2,bounds.Top+bounds.Height/2),2);
      uint x=96,y=96;try{if(GetDpiForMonitor(monitor,0,out x,out y)!=0)x=y=96;}catch(EntryPointNotFoundException){}
      var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
      string workArea = GetMonitorInfo(monitor, ref info) ? info.work.Bounds.ToString() : "";
      return bounds.ToString()+"/"+monitor.ToInt64()+"/"+x+"/"+y+"/"+workArea;
    }
    internal static float ScaleForDisplay(Rectangle bounds) {
      IntPtr monitor = MonitorFromPoint(new Point(bounds.Left + bounds.Width / 2, bounds.Top + bounds.Height / 2), 2);
      uint x = 96, y = 96;
      try { if (GetDpiForMonitor(monitor, 0, out x, out y) == 0 && x > 0) return Math.Max(1f, Math.Min(3f, x / 96f)); }
      catch (EntryPointNotFoundException) { }
      return Math.Max(1f, Math.Min(2f, bounds.Width / 1920f));
    }
    internal static void KeepOnTop(IntPtr window) { SetWindowPos(window,new IntPtr(-1),0,0,0,0,0x213); }
    internal static Rectangle PrimaryWorkArea() {
      var info = new MonitorInfo { size = (uint)Marshal.SizeOf(typeof(MonitorInfo)) };
      return GetMonitorInfo(MonitorFromPoint(new Point(0,0), 1), ref info) ? info.work.Bounds : Screen.PrimaryScreen.WorkingArea;
    }
  }

  // Where the user's own mouse last moved, for the overlay's lock button. A
  // low-level hook records local and remote-desktop mouse movement. Only
  // injected movement bearing the assistant's input marker is skipped; remote tools
  // also set LLMHF_INJECTED. SetCursorPos never reaches the hook.
  // The hook stores one number, so system input never waits on the overlay.
  internal sealed class PointerWatch : IDisposable {
    readonly Native.Hook callback;
    readonly ManualResetEvent ready = new ManualResetEvent(false);
    IntPtr hook; volatile uint threadId; long packed; volatile bool seen, testFed, disposed;
    internal PointerWatch() {
      callback = OnMouse;
      new Thread(Run) { IsBackground = true, Name = "WCU overlay pointer" }.Start();
      ready.WaitOne(2000);
    }
    internal bool Active { get { return hook != IntPtr.Zero; } }
    void Run() {
      Native.Msg message; Native.PeekMessage(out message, IntPtr.Zero, 0, 0, 0);
      threadId = Native.GetCurrentThreadId();
      if (disposed) { ready.Set(); return; }
      hook = Native.SetWindowsHookEx(14, callback, Native.GetModuleHandle(null), 0);
      ready.Set();
      if (hook == IntPtr.Zero) return;
      try { if (!disposed) while (Native.GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { } }
      finally { Native.UnhookWindowsHookEx(hook); hook = IntPtr.Zero; }
    }
    IntPtr OnMouse(int code, IntPtr message, IntPtr data) {
      if (code >= 0 && !testFed) Record(message.ToInt32(), data);
      return Native.CallNextHookEx(hook, code, message, data);
    }
    // MSLLHOOKSTRUCT: pt.x at 0, pt.y at 4, flags at 12 (1 = injected, 2 = injected from a lower integrity level).
    void Record(int kind, IntPtr data) {
      if (kind != 0x200) return;
      int flags=Marshal.ReadInt32(data,12);
      ulong extra=IntPtr.Size==8?unchecked((ulong)Marshal.ReadInt64(data,24)):unchecked((uint)Marshal.ReadInt32(data,20));
      if((flags&0x03)==1&&extra==(ulong)KeyboardWatch.InputMarker){seen=false;return;}
      Interlocked.Exchange(ref packed, ((long)Marshal.ReadInt32(data, 0) << 32) | (uint)Marshal.ReadInt32(data, 4));
      seen = true;
    }
    // Tests feed the same parser a hook record built in memory, so no real input is needed.
    internal void TestFeed(int x, int y, int flags, ulong extra) {
      testFed = true; IntPtr data = Marshal.AllocHGlobal(32);
      try { for (int offset = 0; offset < 32; offset += 4) Marshal.WriteInt32(data, offset, 0); Marshal.WriteInt32(data, 0, x); Marshal.WriteInt32(data, 4, y); Marshal.WriteInt32(data, 12, flags); if(IntPtr.Size==8)Marshal.WriteInt64(data,24,unchecked((long)extra));else Marshal.WriteInt32(data,20,unchecked((int)extra)); Record(0x200, data); }
      finally { Marshal.FreeHGlobal(data); }
    }
    internal bool Latest(out Native.Point point) {
      long value = Interlocked.Read(ref packed); point = new Native.Point((int)(value >> 32), (int)value);
      return seen;
    }
    public void Dispose() { disposed = true; if (threadId != 0) Native.PostThreadMessage(threadId, 0x12, IntPtr.Zero, IntPtr.Zero); }
  }


  // The keyboard callback owns a dedicated message pump. Drawing and pipe
  // writes never run on this thread. Session changes reinstall the hook via
  // Reinstall(); readiness is cleared if replacement fails.
  internal sealed class KeyboardWatch : IDisposable {
    internal static readonly uint InputMarker = ParseInputMarker();
    static uint ParseInputMarker() {
      string raw = Environment.GetEnvironmentVariable("WCU_INPUT_MARKER");
      if (!String.IsNullOrEmpty(raw)) {
        string s = raw.Trim();
        uint parsed;
        if (s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) {
          if (uint.TryParse(s.Substring(2), System.Globalization.NumberStyles.HexNumber, System.Globalization.CultureInfo.InvariantCulture, out parsed) && parsed != 0u) return parsed;
        } else if (uint.TryParse(s, System.Globalization.NumberStyles.Integer, System.Globalization.CultureInfo.InvariantCulture, out parsed) && parsed != 0u) return parsed;
      }
      return 0x57435531u;
    }
    internal static bool OwnInput(uint flags, UIntPtr extra){return (flags&0x10u)!=0&&(flags&0x02u)==0&&extra.ToUInt64()==(ulong)InputMarker;}
    readonly Native.Hook callback;
    readonly EventWaitHandle available;
    readonly ManualResetEvent started = new ManualResetEvent(false);
    readonly Func<int,bool,bool,bool> handle;
    IntPtr hook; uint threadId; volatile bool disposed;
    volatile int installs;
    internal int Installs {get{return installs;}}
    internal KeyboardWatch(string eventName, Func<int,bool,bool,bool> onKey) {
      handle=onKey;callback=OnKey;
      available=new EventWaitHandle(false,EventResetMode.ManualReset,eventName+"-ready");
      new Thread(Run){IsBackground=true,Name="WCU stop keyboard"}.Start();
      if(!started.WaitOne(3000)||!Active)throw new InvalidOperationException("Could not start the stop keyboard listener");
    }
    internal bool Active {get{return hook!=IntPtr.Zero&&!disposed;}}
    void ReplaceHook(){
      var next=Native.SetWindowsHookEx(13,callback,Native.GetModuleHandle(null),0);
      if(next==IntPtr.Zero){available.Reset();return;}
      var old=hook;hook=next;available.Set();installs++;
      if(old!=IntPtr.Zero)Native.UnhookWindowsHookEx(old);
    }
    void Run(){
      Native.Msg message;Native.PeekMessage(out message,IntPtr.Zero,0,0,0);threadId=Native.GetCurrentThreadId();
      try{
        ReplaceHook();started.Set();
        while(!disposed&&Native.GetMessage(out message,IntPtr.Zero,0,0)>0){if(message.message==0x8001)ReplaceHook();else if(message.message==0x8002)handle(0x1B,false,true);}
      }finally{available.Reset();if(hook!=IntPtr.Zero)Native.UnhookWindowsHookEx(hook);hook=IntPtr.Zero;}
    }
    IntPtr OnKey(int code,IntPtr message,IntPtr data){
      if(code>=0){int kind=message.ToInt32();if(kind==0x100||kind==0x104||kind==0x101||kind==0x105){
        var key=(Native.Key)Marshal.PtrToStructure(data,typeof(Native.Key));
        if(handle((int)key.vk,OwnInput(key.flags,key.extra),kind==0x100||kind==0x104))return new IntPtr(1);
      }}
      return Native.CallNextHookEx(hook,code,message,data);
    }
    internal void Reinstall(){if(threadId!=0&&!disposed)Native.PostThreadMessage(threadId,0x8001,IntPtr.Zero,IntPtr.Zero);}
    internal void TestStop(){Native.PostThreadMessage(threadId,0x8002,IntPtr.Zero,IntPtr.Zero);}
    public void Dispose(){disposed=true;available.Reset();if(threadId!=0)Native.PostThreadMessage(threadId,0x12,IntPtr.Zero,IntPtr.Zero);}
  }

  // A generation counter cannot be cleared by another helper starting a new
  // operation. Every live helper retains the mapping and polls on its own thread.
  // Local keyboard cancellation never waits for this cross-process publication.
  internal sealed class StopBus : IDisposable {
    readonly Mutex mutex;
    readonly MemoryMappedFile mapping;
    readonly MemoryMappedViewAccessor view;
    readonly ManualResetEvent closing = new ManualResetEvent(false);
    readonly object gate = new object();
    readonly Thread thread;
    readonly Action stopped;
    readonly StopLedger ledger;
    readonly bool explicitOnly;
    long seen;
    bool disposed;
    internal StopBus(string name, Action onStop, string root = null, bool explicitOnly = false) {
      stopped=onStop;
      this.explicitOnly = explicitOnly;
      if (root == null) {
        mutex=new Mutex(false,name+"-lock");
        mapping=MemoryMappedFile.CreateOrOpen(name,8);
        view=mapping.CreateViewAccessor(0,8);
      } else ledger = new StopLedger(name, root);
      if(!Read(false))throw new InvalidOperationException("Could not initialize shared stop listener");
      thread=new Thread(Run){IsBackground=true,Name="WCU shared stop"};thread.Start();
    }
    bool Acquire(int timeout) {
      try{return mutex.WaitOne(timeout);}catch(AbandonedMutexException){return true;}
    }
    bool Read(bool notify) {
      bool changed=false;
      lock(gate){
        if (disposed) return false;
        if (ledger != null) {
          var state = ledger.Read(250);
          if (state == null) return false;
          changed = state.Generation != seen || state.Latched;
          seen = state.Generation;
        } else {
          if (!Acquire(250)) return false;
          try { long next=view.ReadInt64(0);changed=next!=seen;seen=next; }
          finally { mutex.ReleaseMutex(); }
        }
      }
      if(changed&&notify)stopped();
      return true;
    }
    void Run(){
      while(!closing.WaitOne(40)){
        try{if(!Read(true))stopped();}catch{stopped();return;}
      }
    }
    internal void Publish(){
      if (ledger != null) {
        try { ledger.Mark(explicitOnly); }
        catch { stopped(); }
        return;
      }
      ThreadPool.QueueUserWorkItem(_=>{
        try{
          lock(gate){
            if(disposed)return;
            if(!Acquire(250)){stopped();return;}
            try{seen=unchecked(view.ReadInt64(0)+1);view.Write(0,seen);}
            finally{mutex.ReleaseMutex();}
          }
        }catch{stopped();}
      });
    }
    public void Dispose(){
      closing.Set();thread.Join(2000);
      lock(gate){
        disposed=true;
        if (ledger != null) ledger.Dispose();
        else { view.Dispose(); mapping.Dispose(); mutex.Dispose(); }
      }
      closing.Dispose();
    }
  }

  internal sealed class Controller : ApplicationContext {
    readonly Control dispatcher = new Control();
    readonly EventWaitHandle cancel;
    readonly KeyboardWatch keyboard;
    readonly StopBus stopBus;
    readonly object keyState=new object();
    // The user's last letter (pinyin and other input-method text) and last key
    // that commits or cancels it (space, Enter, a digit, punctuation, Esc,
    // Tab), as positions in the stream of their keys; when that letter came,
    // in milliseconds of composeClock.
    readonly System.Diagnostics.Stopwatch composeClock = System.Diagnostics.Stopwatch.StartNew();
    long keyCount, letterAt = -1, letterIndex = -1, commitIndex = -1;
    bool? testIme, testSystemDown;
    readonly bool testMode;
    readonly CommandJson json = new CommandJson();
    readonly List<Frame> frames = new List<Frame>();
    readonly List<PillWindow> pills = new List<PillWindow>();
    PointerFrame pointer;
    ProgressFrame progress;
    PointerWatch pointerWatch;
    Native.Point? testOverlayCursor;
    DateTime progressPreviewUntil=DateTime.MinValue;
    bool progressCloseWhenIdle;
    string lastTurnKey="",dismissedTurnKey;
    bool progressSettingEnabled=true;
    volatile bool progressAvailable;
    int progressKey,progressModifiers;
    Native.Point? testPointerPoint;
    Rectangle[] displays=new Rectangle[0],testDisplays;
    string displaySignature="";
    DateTime nextDisplayPoll=DateTime.MinValue;
    int displayRevision;
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    volatile bool armed, paused, shuttingDown;
    bool previewOnly;
    readonly HashSet<int> physicalDown = new HashSet<int>(), swallowed = new HashSet<int>();
    string stopShortcut = "";
    int stopKey, stopModifiers;
    DateTime hideAt = DateTime.MaxValue;
    bool indicator = true, cursorIndicator = true, remoteVisible = true;
    int captureDepth;
    bool darkBanner;
    int cursorError;
    string text = "", position = "top";
    StopLabel hint;
    // Whether the banner names the stop keys after its text ("Esc 停止").
    bool stopHintOn = true;
    // "Esc", or "Esc / F8" with a stop key of the user's, in the overlay's words.
    StopLabel StopHint() {
      if (!stopHintOn) return default(StopLabel);
      string keys = stopShortcut == "" ? "Esc" : "Esc / " + stopShortcut.Replace("+", " + ");
      return new StopLabel(keys, Words.Format("stopHint", "").Trim());
    }
    const int idleMs = 800;
    // The automation pointer shows the last target, the glide there and a click's
    // ring. It shows once the assistant has pointed in this series.
    PointerInbox inbox;
    Native.Point? agentTarget;
    PointF agentFrom, agentShown, agentHandle;
    bool reducedMotion;
    bool? testReducedMotion;
    // Share a monotonic clock with the glow. A later report replaces a glide
    // immediately, without delaying the actual input or relying on wall time.
    double glideAt, glideMs, rippleAt = double.NegativeInfinity;
    const double RippleMs = 420;
    readonly System.Diagnostics.Stopwatch breatheClock = System.Diagnostics.Stopwatch.StartNew();
    // Under Foreground the assistant moves the real pointer: the Windows pointer itself
    // wears the assistant's triangle, and the glow and a click's ring follow it.
    bool replaceCursor;
    bool SkinWanted { get { return armed && !paused && cursorIndicator && replaceCursor; } }

    internal Controller(string eventName, bool tests, string controlRoot, string stopGroup, bool explicitOnly) {
      testMode = tests;
      cancel = new EventWaitHandle(false, EventResetMode.ManualReset, eventName);
      var handle = dispatcher.Handle;
      cancel.Reset();
      stopBus=new StopBus(stopGroup ?? NativeControl.LegacyStopGroup(eventName, tests),()=>{if(armed&&!paused&&!shuttingDown)Stop("shared-stop",false);},controlRoot,explicitOnly);
      keyboard=new KeyboardWatch(eventName,HandleKey);
      inbox=new PointerInbox(Reported);
      SystemEventsSubscribe();
      RefreshMotion();
      timer.Interval = 35;
      timer.Tick += delegate { Tick(); };
      SyncTimer();
      new Thread(ReadCommands) { IsBackground = true, Name = "WCU takeover control" }.Start();
      RefreshDisplays(true);
      // The Windows process id: under WSL the server sees only the id of the
      // interop process that started this one.
      Emit(new { kind = "ready", hookActive = keyboard.Active, isolatedProgress = false, monitors = displays.Length, pid = System.Diagnostics.Process.GetCurrentProcess().Id });
    }
    void Tick() {
      // A window the user is moving or resizing goes once they are done.
      if(progress!=null&&progressPreviewUntil!=DateTime.MaxValue&&DateTime.UtcNow>progressPreviewUntil&&!progress.Adjusting){progressPreviewUntil=DateTime.MinValue;CloseProgress();}
      if(progressCloseWhenIdle&&progress!=null&&!progress.Adjusting)CloseProgress();
      if(progress!=null)progress.ApplyPendingPlacement();
      TrackProgressPointer();

      double elapsed = hideAt == DateTime.MaxValue ? -1 : (DateTime.UtcNow - hideAt).TotalMilliseconds;
      if (elapsed >= 160) { HideFrames(); HidePointer(); ForgetAgentPointer(); armed = previewOnly = false; CursorSkin.Restore(); hideAt = DateTime.MaxValue; SyncTimer(); return; }
      byte alpha = elapsed >= 0 ? (byte)Math.Max(0, 255 * (1 - elapsed / 160)) : (byte)255;
      if(armed&&!paused)RefreshDisplays(false);
      UpdatePointer(alpha);
      PresentBanner(alpha);
      SyncTimer();
    }
    // While something moves, frames follow the screen's own beat: one thread
    // waits for each DWM composition, another asks the UI thread for one frame
    // at each, so the glow keeps pace with the pointer (a WinForms timer ticks
    // at 15.6 ms at best, out of step with the screen). DWM may compose
    // nothing for a long while (a still or locked screen); the frame thread
    // then waits at most a frame's time.
    Thread framePump, beat; int framePending, pumpedFrames; volatile bool framesWanted;
    readonly ManualResetEvent frameWake = new ManualResetEvent(false);
    readonly AutoResetEvent composed = new AutoResetEvent(false);
    void Beat() {
      while (!shuttingDown) {
        if (!framesWanted) { frameWake.WaitOne(500); continue; }
        if (Native.DwmFlush() != 0) Thread.Sleep(8);
        composed.Set();
      }
    }
    void PumpFrames() {
      while (!shuttingDown) {
        if (!framesWanted) { frameWake.WaitOne(500); continue; }
        composed.WaitOne(12);
        if (!framesWanted || Interlocked.CompareExchange(ref framePending, 1, 0) != 0) continue;
        try { dispatcher.BeginInvoke(new Action(FrameTick)); }
        catch (InvalidOperationException) { Interlocked.Exchange(ref framePending, 0); return; }
      }
    }
    void FrameTick() { Interlocked.Exchange(ref framePending, 0); if (!shuttingDown && framesWanted) { pumpedFrames++; Tick(); } }
    void SyncTimer() {
      bool active = !shuttingDown && (armed || hideAt != DateTime.MaxValue || frames.Count > 0 || pointer != null || progress != null);
      // Faster frames while something moves: the pointer's glide or ring, the
      // banner sliding in.
      bool moving = active && (Moving() || pills.Exists(pill => pill.Sliding));
      if (moving && !framesWanted) {
        if (framePump == null) {
          framePump = new Thread(PumpFrames) { IsBackground = true, Name = "WCU takeover frames" }; framePump.Start();
          beat = new Thread(Beat) { IsBackground = true, Name = "WCU takeover beat" }; beat.Start();
        }
      }
      framesWanted = moving;
      if (moving) frameWake.Set(); else frameWake.Reset();
      if (timer.Interval != 35) timer.Interval = 35;
      if (active && !timer.Enabled) timer.Start();
      else if (!active && timer.Enabled) timer.Stop();
    }

    void SystemEventsSubscribe() { Microsoft.Win32.SystemEvents.DisplaySettingsChanged += DisplaysChanged; Microsoft.Win32.SystemEvents.SessionSwitch += SessionChanged; Microsoft.Win32.SystemEvents.UserPreferenceChanged += PreferencesChanged; }
    void RefreshMotion() {
      int enabled;
      bool reduce = testReducedMotion ?? (Native.SystemParametersInfo(0x1042, 0, out enabled, 0) && enabled == 0); // SPI_GETCLIENTAREAANIMATION
      if (reduce == reducedMotion) return;
      reducedMotion = reduce;
      glideMs = 0;
      rippleAt = double.NegativeInfinity;
      if (pointer != null) UpdatePointer(255);
      SyncTimer();
    }
    void PreferencesChanged(object sender,Microsoft.Win32.UserPreferenceChangedEventArgs args) {
      if (shuttingDown) return;
      try { dispatcher.BeginInvoke(new Action(RefreshMotion)); } catch (InvalidOperationException) { }
    }
    void SessionChanged(object sender,Microsoft.Win32.SessionSwitchEventArgs args) {
      lock(keyState){physicalDown.Clear();swallowed.Clear();}
      if(keyboard!=null)keyboard.Reinstall();
      DisplaysChanged(sender,EventArgs.Empty);
    }
    void DisplaysChanged(object sender, EventArgs args) {
      if (shuttingDown) return;
      try { dispatcher.BeginInvoke((Action)delegate { RefreshDisplays(true); UpdatePointer(255); SyncTimer(); }); } catch (InvalidOperationException) { }
    }
    bool RefreshDisplays(bool force) {
      if(!force&&DateTime.UtcNow<nextDisplayPoll)return false;
      nextDisplayPoll=DateTime.UtcNow.AddMilliseconds(500);
      bool nextDark = Pill.WindowsAppUsesDarkTheme();
      if (nextDark != darkBanner) {
        darkBanner = nextDark;
        foreach (var pill in pills) pill.SetDarkTheme(darkBanner);
      }
      Rectangle[] next=testMode&&testDisplays!=null?testDisplays:Native.ActiveDisplays();
      string signature=String.Join(";",Array.ConvertAll(next,delegate(Rectangle r){return Native.DisplayIdentity(r);}));
      if(signature==displaySignature){foreach(var frame in frames)Native.KeepOnTop(frame.Handle);foreach(var pill in pills)Native.KeepOnTop(pill.Handle);if(pointer!=null)Native.KeepOnTop(pointer.Handle);return false;}
      displays=next;displaySignature=signature;displayRevision++;
      if(progress!=null)progress.DisplayChanged(testMode ? testDisplays : null);
      HideFrames();HidePointer();
      if(armed&&!paused&&indicator)ShowFrames();
      return true;
    }
    void ConfigureVisibility(bool visible) {
      remoteVisible=visible;
      ApplyCaptureVisibility();
    }
    void ApplyCaptureVisibility() {
      bool visible=remoteVisible&&captureDepth==0;
      foreach(var frame in frames)frame.SetRemoteVisible(visible);
      foreach(var pill in pills)pill.SetRemoteVisible(visible);
      if(pointer!=null)pointer.SetRemoteVisible(visible);
      if(progress!=null&&progress.IsHandleCreated)Native.ApplyDisplayAffinity(progress,visible);
    }
    void Emit(object value) { lock (json) { Console.Out.WriteLine(json.Serialize(value)); Console.Out.Flush(); } }
    void ReadCommands() {
      try {
        string line;
        while ((line = Console.ReadLine()) != null) {
          var command = new CommandJson().Deserialize<Dictionary<string,object>>(line);
          if(Get(command,"command","")=="cancel_input"){
            cancel.Set();object id;command.TryGetValue("id",out id);if(id!=null)Emit(new {id=id,ok=true});continue;
          }
          if(Get(command,"command","")=="input_state"){
            object id;command.TryGetValue("id",out id);Emit(new {id=id,ok=true,composing=Composing()});continue;
          }
          dispatcher.BeginInvoke((Action)(() => Dispatch(command)));
        }
      } catch (Exception error) { Console.Error.WriteLine(error.Message); }
      finally { try { cancel.Set(); } catch (ObjectDisposedException) { } try { dispatcher.BeginInvoke((Action)(() => ExitThread())); } catch (InvalidOperationException) { } }
    }
    static T Get<T>(Dictionary<string,object> command, string name, T fallback) {
      object value; return command.TryGetValue(name, out value) ? (T)Convert.ChangeType(value, typeof(T)) : fallback;
    }
    void Dispatch(Dictionary<string,object> command) {
      object id; command.TryGetValue("id", out id);
      try {
        bool consumed = false;
        string action = Get(command, "command", "");
        object strings; if (command.TryGetValue("strings", out strings)) Words.Use(strings);
        if(action=="capture_begin"){
          captureDepth++;ApplyCaptureVisibility();
          if (captureDepth == 1 && remoteVisible && (frames.Count > 0 || pills.Count > 0 || pointer != null || progress != null)) Native.DwmFlush();
        } else if(action=="capture_end"){
          captureDepth=Math.Max(0,captureDepth-1);ApplyCaptureVisibility();
        } else if (action == "begin" || action == "preview") {
          if (paused) throw new InvalidOperationException("COMPUTER_USE_STOPPED_BY_USER");
          string prevShortcut = stopShortcut;
          ConfigureShortcut(Get(command, "stopShortcut", stopShortcut));
          bool nextIndicator = Get(command, "indicatorEnabled", true);
          ConfigureVisibility(Get(command,"remoteIndicatorVisible",true));
          cursorIndicator = Get(command, "cursorIndicatorEnabled", true);
          stopHintOn = Get(command, "indicatorStopHint", true);
          string nextText = Get(command, "indicatorText", Words.Get("indicatorDefault")), nextPosition = Get(command, "indicatorPosition", "top");
          StopLabel nextHint = StopHint();
          bool rebuild = nextIndicator != indicator || nextText != text || !nextHint.Equals(hint) || nextPosition != position || prevShortcut != stopShortcut || frames.Count == 0;
          indicator = nextIndicator; text = nextText; hint = nextHint; position = nextPosition;
          replaceCursor=Get(command,"replaceCursor",false);
          bool alreadyArmed=armed;
          // Microsoft documents that Windows may remove a low-level hook that
          // overruns its timeout, without telling the owner; Esc would then stop
          // nothing. Install a fresh hook each time a series arms the listener.
          if(!alreadyArmed&&keyboard!=null)keyboard.Reinstall();
          armed=true;previewOnly=action=="preview"&&(!alreadyArmed||previewOnly);
          hideAt=previewOnly?DateTime.UtcNow.AddMilliseconds(OverlayPreview.IndicatorMs):DateTime.MaxValue;
          bool displaysRebuilt=RefreshDisplays(true);
          if (!indicator) HideFrames();
          else if (rebuild&&!displaysRebuilt) { HideFrames(); ShowFrames(); }
          // A new call in the same series keeps the current glow. Uploading
          // the full desktop bitmap at 255 would flash on every begin.
          else PresentBanner(255);
          // A preview shows the automation pointer gliding beside the user's own.
          if(previewOnly&&cursorIndicator&&!agentTarget.HasValue){Native.Point here;if(Native.GetCursorPos(out here)){PointTo(here.x+40,here.y+30,false);PointTo(here.x+150,here.y+90,true);}}
          UpdatePointer(255);
        } else if (action == "progress") {
          bool enabled=Get(command,"enabled",false),preview=Get(command,"preview",false);
          object supplied;
          var data=command.TryGetValue("progress",out supplied)?supplied as Dictionary<string,object>:null;
          var settings=command.TryGetValue("settings",out supplied)?supplied as Dictionary<string,object>:null;
          if(!armed && settings!=null)cursorIndicator=Get(settings,"cursorIndicatorEnabled",true);
          bool settingEnabled=settings==null||Get(settings,"progressOverlayEnabled",true);
          if(progressSettingEnabled&&!settingEnabled){progressPreviewUntil=DateTime.MinValue;dismissedTurnKey=null;}
          progressSettingEnabled=settingEnabled;
          if(preview){dismissedTurnKey=null;progressPreviewUntil=DateTime.UtcNow.AddMilliseconds(OverlayPreview.ProgressMs);}
          if(!enabled){lastTurnKey="";dismissedTurnKey=null;}
          else if(!preview){
            string explicitKey=Get(command,"turnKey","");
            long startedAt=ProgressFrame.Whole(data,"startedAt");
            string currentTurnKey=explicitKey!=""?explicitKey:(startedAt>0?startedAt.ToString():"active");
            lastTurnKey=currentTurnKey;
            if(dismissedTurnKey!=null&&currentTurnKey!=dismissedTurnKey)dismissedTurnKey=null;
            if(dismissedTurnKey!=null){Emit(new {id=id,ok=true,progressVisible=false});return;}
          }
          bool leavingPreview=enabled&&!preview&&progressPreviewUntil!=DateTime.MaxValue&&progressPreviewUntil!=DateTime.MinValue;
          if(enabled&&!preview)progressPreviewUntil=DateTime.MaxValue;
          if(!enabled&&(progressPreviewUntil==DateTime.MaxValue||DateTime.UtcNow>=progressPreviewUntil)){if(progress!=null&&progress.Adjusting)progressCloseWhenIdle=true;else CloseProgress();}
          else {
            progressCloseWhenIdle=false;
            bool fresh=progress==null;
            if(fresh){progress=new ProgressFrame(delegate(Dictionary<string,object> patch,Dictionary<string,object> baseline){Emit(new {kind="progress-layout",patch=patch,@base=baseline});},delegate {
              bool wasPreview=(progressPreviewUntil!=DateTime.MinValue&&progressPreviewUntil!=DateTime.MaxValue&&DateTime.UtcNow<progressPreviewUntil)||(progress!=null&&progress.IsPreview);
              progressPreviewUntil=DateTime.MinValue;
              if(!wasPreview&&lastTurnKey!="")dismissedTurnKey=lastTurnKey;
              CloseProgress();
            });
            progressAvailable=true;}
            progress.RefreshContent(settings,Get(command,"remoteIndicatorVisible",true)&&captureDepth==0,
              enabled,data,preview ? "" : lastTurnKey);
            lock(keyState){int savedKey=stopKey,savedModifiers=stopModifiers;string savedShortcut=stopShortcut;
            ConfigureShortcut(settings!=null?Get(settings,"progressLockShortcut",""):"");progressKey=stopKey;progressModifiers=stopModifiers;
            stopKey=savedKey;stopModifiers=savedModifiers;stopShortcut=savedShortcut;}
            if(fresh)progress.Show();
            // The adjustment preview unlocks only while it lasts; the saved lock
            // state is untouched unless the user toggles it themselves.
            if(preview)progress.BeginPreview();else if(leavingPreview)progress.EndPreview();
          }
        } else if(action=="test_progress_close"&&testMode){
          if(progress!=null)progress.RequestClose();
        } else if(action=="test_progress_layout"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          progress.Bounds=new Rectangle(Get(command,"x",100),Get(command,"y",100),Get(command,"width",500),Get(command,"height",350));progress.EmitLayout();
        } else if (action == "test_render_progress" && testMode) {
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,capture=progress.CaptureProgress(Get(command,"path",""),Get(command,"screen",false))});return;
        } else if(action=="test_progress_scroll"&&testMode){
          if(progress!=null){if(Get(command,"wheel",false))progress.ScrollWheel(Get(command,"delta",120));else progress.ScrollLines(Get(command,"lines",0));}
        } else if(action=="test_progress_dpi"&&testMode){
          if(progress!=null)progress.TestDpi((float)Get(command,"scale",1.0));
        } else if(action=="test_progress_scrollbar"&&testMode){
          if(progress!=null)progress.TestScrollbar(Get(command,"x",0),Get(command,"y",0),Get(command,"endY",0));
        } else if(action=="test_progress_hittest"&&testMode){
          if(progress==null)throw new InvalidOperationException("No progress window");
          Emit(new {id=id,ok=true,hit=progress.TestHitAt(Get(command,"x",20),Get(command,"y",20))});return;
        } else if(action=="test_progress_close_click"&&testMode){
          if(progress!=null)progress.TestCloseClick();
        } else if(action=="test_progress_lock_click"&&testMode){
          if(progress!=null)progress.TestLockClick();
        } else if(action=="test_progress_pointer"&&testMode){
          // Feed actual hook flags and extra-info through the real parser.
          // Existing injected test records default to the MCP input marker.
          testOverlayCursor=new Native.Point(Get(command,"x",0),Get(command,"y",0));
          int flags=Get(command,"hookFlags",-1);
          if(flags>=0){if(pointerWatch==null)pointerWatch=new PointerWatch();pointerWatch.TestFeed(Get(command,"x",0),Get(command,"y",0),flags,(ulong)Get<long>(command,"extra",(flags&1)!=0?(long)(ulong)KeyboardWatch.InputMarker:0L));}
          TrackProgressPointer();
        } else if(action=="test_progress_backdrop"&&testMode){
          if(progress!=null)progress.ShowTestBackdrop();
        } else if(action=="test_progress_resize_redraw"&&testMode){
          if(progress!=null)progress.TestResizeRedraw(Get(command,"enabled",true));
        } else if(action=="test_block_ui_stop"&&testMode){
          new Thread(()=>{Thread.Sleep(80);keyboard.TestStop();}){IsBackground=true}.Start();
          Thread.Sleep(Get(command,"milliseconds",500));
        } else if (action == "configure") {
          string prevShortcut = stopShortcut;
          ConfigureShortcut(Get(command, "stopShortcut", ""));
          stopHintOn = Get(command, "indicatorStopHint", stopHintOn);
          ConfigureVisibility(Get(command,"remoteIndicatorVisible",remoteVisible));
          cursorIndicator = Get(command, "cursorIndicatorEnabled", cursorIndicator); replaceCursor = Get(command, "replaceCursor", replaceCursor); UpdatePointer(255);
          StopLabel nextHint = StopHint();
          bool hintChanged = !nextHint.Equals(hint); hint = nextHint;
          if ((prevShortcut != stopShortcut || hintChanged) && armed && !paused && indicator && frames.Count > 0) { HideFrames(); ShowFrames(); }
        } else if (action == "end") {
          // The desktop idle timer and the progress publisher can both end
          // the same turn. Never restart a fade that is already in progress.
          if (armed && (hideAt == DateTime.MaxValue || previewOnly))
            hideAt = DateTime.UtcNow.AddMilliseconds(idleMs);
        } else if (action == "preview_cancel") {
          if (previewOnly) hideAt = DateTime.UtcNow;
        } else if (action == "stop") {
          Stop("user");
        } else if (action == "pause") {
          Stop("local",false,false);
        } else if (action == "resume") {
          paused = false; armed = false; cancel.Reset(); HideFrames(); HidePointer(); ForgetAgentPointer(); CursorSkin.Restore(); hideAt = DateTime.MaxValue;
        } else if (action == "close") {
          cancel.Set(); CursorSkin.Restore(); ExitThread();
        } else if (action == "test_key" && testMode) {
          bool injected=Get(command,"injected",false);
          uint flags=(uint)Get<long>(command,"flags",injected?0x10L:0L);
          ulong extra=(ulong)Get<long>(command,"extra",injected?(long)(ulong)KeyboardWatch.InputMarker:0L);
          object systemDown; testSystemDown = command.TryGetValue("systemDown", out systemDown) && systemDown != null ? (bool?)Convert.ToBoolean(systemDown) : null;
          consumed = HandleKey(Get(command, "vk", 0), KeyboardWatch.OwnInput(flags,new UIntPtr(extra)), Get(command, "down", true));
        } else if (action == "test_ime" && testMode) {
          object native; testIme = command.TryGetValue("native", out native) && native != null ? (bool?)Convert.ToBoolean(native) : null;
        } else if (action == "test_render" && testMode) {
          using (var image = Frame.Draw(1200, 675, Get(command, "indicatorText", text), Get(command, "indicatorPosition", "top"), (float)Get(command, "scale", 0.0), new StopLabel(Get(command, "stopKeys", ""), Get(command, "stopHint", "")), Get(command, "darkTheme", false))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_render_pointer" && testMode) {
          float zoom=(float)Get(command,"scale",2.0);
          using (var image = Get(command,"skin",false) ? CursorSkin.DrawArrow(zoom) : PointerFrame.Draw(zoom, (float)Get(command,"ripple",-1.0), 0f, Get(command,"arrow",true))) image.Save(Get(command, "path", ""), ImageFormat.Png);
        } else if (action == "test_pointer_source" && testMode) {
          testPointerPoint=new Native.Point(Get(command,"x",200),Get(command,"y",200)); agentTarget=null; UpdatePointer(255);
        } else if (action == "test_pointer_motion" && testMode) {
          testReducedMotion=command.ContainsKey("reduce")?(bool?)Get(command,"reduce",false):null;
          RefreshMotion();
        } else if (action == "test_point_to" && testMode) {
          Reported(Get(command,"x",200),Get(command,"y",200),Get(command,"click",false));
        } else if (action == "test_frames" && testMode) {
          int counted = pumpedFrames; pumpedFrames = 0;
          Emit(new { id=id,ok=true,frames=counted,edgeUploads=frames.ConvertAll(frame=>frame.Uploads),
            glideMs=glideMs, ring=pointer!=null&&pointer.RingVisible, reducedMotion=reducedMotion,
            midpoint=agentTarget.HasValue?GlidePoint(.5):PointF.Empty,
            tipX=pointer!=null?pointer.TipX:0, tipY=pointer!=null?pointer.TipY:0 }); return;
        } else if (action == "test_pill_scale" && testMode) {
          Emit(new { id=id,ok=true,scale=Pill.ScreenScale(Get(command,"width",1920),(float)Get(command,"scale",1.0)) }); return;
        } else if (action == "test_pointer_layout" && testMode) {
          var bounds = PointerFrame.LayoutForPoint(new Native.Point(Get(command,"x",0),Get(command,"y",0)), new Rectangle(Get(command,"left",0),Get(command,"top",0),Get(command,"width",1920),Get(command,"height",1080)), (float)Get(command,"scale",1.0));
          Emit(new { id=id,ok=true,left=bounds.X,top=bounds.Y,width=bounds.Width,height=bounds.Height }); return;
        } else if(action=="test_displays"&&testMode) {
          object supplied;if(!command.TryGetValue("displays",out supplied)||!(supplied is System.Collections.IEnumerable))throw new ArgumentException("Displays array required");
          var next=new List<Rectangle>();
          foreach(var item in (System.Collections.IEnumerable)supplied){var r=item as Dictionary<string,object>;if(r==null)throw new ArgumentException("Display object required");int width=Get(r,"width",0),height=Get(r,"height",0);if(width<64||height<64||width>8192||height>8192)throw new ArgumentException("Invalid test display size");next.Add(new Rectangle(Get(r,"left",0),Get(r,"top",0),width,height));}
          testDisplays=next.ToArray();nextDisplayPoll=DateTime.MinValue;
        } else if(action=="test_restore_displays"&&testMode) {
          testDisplays=null;nextDisplayPoll=DateTime.MinValue;
        } else if (action != "status") throw new InvalidOperationException("Unknown takeover command");
        ApplyCaptureVisibility();
        SyncTimer();
        if (testMode || action == "status") {
          Native.Point livePoint; bool liveCursorAvailable=Native.GetCursorPos(out livePoint);
          Emit(new { id = id, ok = true, armed = armed, paused = paused, cancelled = cancel.WaitOne(0), consumed = consumed, keyboardInstalls = keyboard != null ? keyboard.Installs : 0, uiWindowCount=Application.OpenForms.Count, stopShortcut = stopShortcut, windows = frames.Count, progressVisible=progress!=null, progressWindow=progress!=null?progress.Handle.ToInt64():0, progressClickThrough=progress!=null&&progress.ClickThrough, progressContent=progress!=null?progress.Content:null, progressLocked=progress!=null&&progress.Locked, progressHover=progress!=null?progress.HoverStatus():null, pointerWatchActive=pointerWatch!=null&&pointerWatch.Active, progressReading=progress!=null?progress.ReadingStatus():null, progressOpacity=progress!=null?progress.BackgroundOpacity:0, progressBounds=progress!=null?new {x=progress.Left,y=progress.Top,width=progress.Width,height=progress.Height}:null, remoteIndicatorVisible=remoteVisible, overlayCaptureExcluded=frames.Count>0&&frames.TrueForAll(frame=>frame.CaptureExcluded)&&pills.TrueForAll(pill=>pill.CaptureExcluded), overlayClickThrough=frames.Count>0&&frames.TrueForAll(frame=>frame.ClickThrough)&&pills.TrueForAll(pill=>pill.ClickThrough), banners=pills.Count, cursorSkin=CursorSkin.Applied, replaceCursor=replaceCursor, displayRevision=displayRevision, displays=Array.ConvertAll(displays,r=>new {left=r.Left,top=r.Top,width=r.Width,height=r.Height}), overlayBounds=frames.ConvertAll(frame=>new {left=frame.DisplayBounds.Left,top=frame.DisplayBounds.Top,width=frame.DisplayBounds.Width,height=frame.DisplayBounds.Height}), cursorError = cursorError, liveCursorAvailable = liveCursorAvailable, pointerSource = testPointerPoint.HasValue ? "test-seam" : "windows", pointerVisible = pointer != null, pointerClickThrough = pointer != null && pointer.ClickThrough, pointerCaptureExcluded = pointer != null && pointer.CaptureExcluded, agentPointer = agentTarget.HasValue ? new { x = agentTarget.Value.x, y = agentTarget.Value.y, shownX = (int)Math.Round(agentShown.X), shownY = (int)Math.Round(agentShown.Y) } : null, foreground = Native.GetForegroundWindow().ToInt64() });
        } else {
          Emit(new { id = id, ok = true, armed = armed, paused = paused, cancelled = cancel.WaitOne(0) });
        }
      } catch (Exception error) { Emit(new { id = id, ok = false, error = error.Message }); }
    }
    // Under keyState. Shortcuts (Ctrl, Alt, Win) and Shift+letter (Latin
    // capitals) neither start nor end input-method text.
    void TrackComposition(int vk) {
      int held = 0; foreach (int key in physicalDown) if (key != vk) held |= Modifier(key);
      if ((held & 11) != 0) return;
      keyCount++;
      bool letter = (vk >= 0x41 && vk <= 0x5A) || vk == 0xDE || vk == 0xBA;
      if (letter) { if ((held & 4) == 0) { letterIndex = keyCount; letterAt = composeClock.ElapsedMilliseconds; } return; }
      bool commit = vk == 0x20 || vk == 0x0D || vk == 0x1B || vk == 0x09 || (vk >= 0x30 && vk <= 0x39) || (vk >= 0x60 && vk <= 0x69) || (vk >= 0xBB && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDD);
      if (commit) commitIndex = keyCount;
    }
    // The user is in the middle of input-method text: a letter came last,
    // within 4 s, and the window in front has its input method in native mode
    // (or does not say). Low disruption waits for it before borrowing input.
    bool Composing() {
      long letter, commit, at, now = composeClock.ElapsedMilliseconds;
      lock (keyState) { letter = letterIndex; commit = commitIndex; at = letterAt; }
      if (letter < 0 || letter < commit || now - at > 4000) return false;
      bool? native = testMode && testIme.HasValue ? testIme : Native.ImeNative();
      return native != false;
    }
    static int Modifier(int vk) {
      if (vk == 0x11 || vk == 0xA2 || vk == 0xA3) return 1;
      if (vk == 0x12 || vk == 0xA4 || vk == 0xA5) return 2;
      if (vk == 0x10 || vk == 0xA0 || vk == 0xA1) return 4;
      if (vk == 0x5B || vk == 0x5C) return 8;
      return 0;
    }
    void ConfigureShortcut(string shortcut) {
      int nextKey = 0, nextModifiers = 0;
      if (shortcut.Length > 0) {
        string[] parts = shortcut.Split('+');
        for (int i = 0; i < parts.Length - 1; i++) {
          int flag = parts[i] == "Ctrl" ? 1 : parts[i] == "Alt" ? 2 : parts[i] == "Shift" ? 4 : parts[i] == "Win" ? 8 : 0;
          if (flag == 0 || (nextModifiers & flag) != 0) throw new ArgumentException("Invalid stop shortcut modifiers");
          nextModifiers |= flag;
        }
        string key = parts[parts.Length - 1]; int number;
        if (key.Length == 1 && ((key[0] >= 'A' && key[0] <= 'Z') || (key[0] >= '0' && key[0] <= '9'))) nextKey = key[0];
        else if (key.StartsWith("F") && int.TryParse(key.Substring(1), out number) && number >= 1 && number <= 24) nextKey = 0x6F + number;
        else {
          var common = new Dictionary<string,int> { {"Space",0x20},{"Enter",0x0D},{"Tab",0x09},{"Backspace",0x08},{"Delete",0x2E},{"Insert",0x2D},{"Home",0x24},{"End",0x23},{"PageUp",0x21},{"PageDown",0x22},{"Up",0x26},{"Down",0x28},{"Left",0x25},{"Right",0x27},{"Pause",0x13},{"CapsLock",0x14},{"NumLock",0x90},{"ScrollLock",0x91} };
          if (!common.TryGetValue(key, out nextKey)) throw new ArgumentException("Invalid stop shortcut key");
        }
      }
      lock(keyState){stopShortcut = shortcut; stopKey = nextKey; stopModifiers = nextModifiers;}
    }
    bool HandleKey(int vk, bool ownInput, bool down) { lock(keyState) {
      if (ownInput) return false;
      // Swallow a release only when its press was swallowed and Windows has the
      // key up as well. A press can reach Windows anyway: a hook call that runs
      // past LowLevelHooksTimeout is passed on. Swallowing its release would then
      // leave the key down for every app, and a stuck Esc cancels every drag and
      // drop until it is pressed again. The hook runs before Windows updates
      // the key's asynchronous state, so GetAsyncKeyState still shows the press.
      if (!down) { physicalDown.Remove(vk); return swallowed.Remove(vk) && !SystemKeyDown(vk); }
      physicalDown.Add(vk);
      TrackComposition(vk);
      if (swallowed.Contains(vk)) return true;
      int modifiers = 0; foreach (int key in physicalDown) modifiers |= Modifier(key);
      if(progressAvailable&&progressKey!=0&&vk==progressKey&&modifiers==progressModifiers&&!(armed&&!paused&&vk==stopKey&&modifiers==stopModifiers)){
        swallowed.Add(vk);if(dispatcher.InvokeRequired)dispatcher.BeginInvoke((Action)(()=>{if(progress!=null)progress.SetLocked(!progress.Locked,true);}));else progress.SetLocked(!progress.Locked,true);return true;
      }
      if (!armed || paused) return false;
      if (vk != 0x1B && (stopKey == 0 || vk != stopKey || modifiers != stopModifiers)) return false;
      swallowed.Add(vk);
      // Signal the worker first, before any rendering or pipe activity.
      cancel.Set(); Stop(vk == 0x1B ? "escape" : "shortcut"); return true;
    }}
    bool SystemKeyDown(int vk) {
      return testMode && testSystemDown.HasValue ? testSystemDown.Value : (Native.GetAsyncKeyState(vk) & 0x8000) != 0;
    }
    void Stop(string reason, bool broadcast=true, bool notify=true) {
      cancel.Set();paused=true;armed=false;
      if(broadcast)stopBus.Publish();
      Action draw=()=>{hideAt=DateTime.MaxValue;HideFrames();HidePointer();ForgetAgentPointer();CursorSkin.Restore();SyncTimer();};
      if(dispatcher.InvokeRequired){
        try{dispatcher.BeginInvoke(draw);}catch(InvalidOperationException){}
        if (notify) ThreadPool.QueueUserWorkItem(_=>Emit(new {kind="stopped",reason=reason}));
      }else{draw();if (notify) Emit(new {kind="stopped",reason=reason});}
    }
    void ShowFrames() {
      foreach (var bounds in displays) {
        float scale = Native.ScaleForDisplay(bounds); bool visible = remoteVisible&&captureDepth==0;
        var frame = new Frame(bounds, visible, scale); frames.Add(frame); frame.Show(); frame.Present(255);
        var pill = new PillWindow(bounds, text, hint, position, visible, scale, darkBanner); pills.Add(pill); pill.Show(); pill.Present(255, breatheClock.ElapsedMilliseconds);
      }
    }
    void HideFrames() { foreach (var frame in frames) frame.Dispose(); frames.Clear(); foreach (var pill in pills) pill.Dispose(); pills.Clear(); }
    // The edge glow breathes (its opacity only) and the pill slides in, fades
    // in and pulses its dot; both fade out together when the series ends.
    const double BreatheMs = 2600;
    long glowAt = -1000;
    void PresentBanner(byte alpha) {
      if (frames.Count == 0 && pills.Count == 0) return;
      long clock = breatheClock.ElapsedMilliseconds;
      double breathe = .5 - .5 * Math.Cos(2 * Math.PI * (clock % (long)BreatheMs) / BreatheMs);
      byte glow = (byte)Math.Round(alpha * (1 - .26 * breathe));
      // Each change of the full-screen glow recomposes the whole screen, so
      // breathing changes it about 15 times a second; fading out is not held back.
      if (alpha < 255 || clock - glowAt >= 66) { glowAt = clock; foreach (var frame in frames) frame.Fade(glow); }
      foreach (var pill in pills) pill.Present(alpha, clock);
    }
    // A cubic Bezier with its last two points at the target brakes to rest.
    // Store only the first handle relative to the start, in screen pixels.
    PointF GlidePoint(double t) {
      var end=agentTarget.Value;
      if (t>=1 || glideMs==0) return new PointF(end.x,end.y);
      double u=1-t, travelled=t*t*(3-2*t), bend=3*t*u*u;
      return new PointF((float)(agentFrom.X+(end.x-agentFrom.X)*travelled+agentHandle.X*bend),
                        (float)(agentFrom.Y+(end.y-agentFrom.Y)*travelled+agentHandle.Y*bend));
    }
    // A move or click the assistant reports (or a test sends): glide from where the
    // pointer shows now; a click's ring spreads once it arrives.
    void PointTo(int x, int y, bool click) {
      if (shuttingDown) return;
      double now = breatheClock.Elapsed.TotalMilliseconds;
      bool same = agentTarget.HasValue && agentTarget.Value.x == x && agentTarget.Value.y == y;
      // The foreground pointer has already travelled. In background mode
      // settle a click in a few frames and give a plain move more time.
      bool follow = agentTarget.HasValue && !SkinWanted && !reducedMotion;
      double t = !follow || glideMs == 0 ? 1 : Math.Min(1,(now-glideAt)/glideMs);
      if (same && follow && !click) return;
      agentShown = follow ? GlidePoint(t) : new PointF(x,y);
      double dx = x-agentShown.X, dy = y-agentShown.Y;
      double distance = Math.Sqrt(dx * dx + dy * dy);
      double cadence = Math.Max(24, (now - glideAt) * .7);
      double duration = distance < 2 ? 0 : click ? Math.Min(58, cadence) : Math.Min(155, 45 + 4 * Math.Sqrt(distance));
      // The handle contributes at most 4/9 of its offset. Bend up for
      // horizontal travel and sideways for vertical travel, even on return.
      double limit = 2.25 * Math.Min(24, distance*.06);
      if (t < 1 && duration > 0) {
        // Continue the previous tangent, limiting momentum on a sharp turn.
        var end=agentTarget.Value;
        double k=(1-t)*duration/glideMs;
        double hx=k*(2*t*(end.x-agentFrom.X)+(1-3*t)*agentHandle.X);
        double hy=k*(2*t*(end.y-agentFrom.Y)+(1-3*t)*agentHandle.Y);
        double scale=Math.Min(1,limit/Math.Max(.001,Math.Sqrt(hx*hx+hy*hy)));
        agentHandle=new PointF((float)(hx*scale),(float)(hy*scale));
      } else {
        double curve=distance<48 ? 0 : limit/distance*(dx<0?-1:1);
        agentHandle=new PointF((float)(dx*.62+dy*curve),(float)(dy*.62-dx*curve));
      }
      // Keep a trip within one display visible even along its top edge.
      // A Bezier stays inside the convex hull of its controls.
      if (duration > 0) foreach (var display in displays) {
        if (!display.Contains(x,y) || !display.Contains(Point.Round(agentShown))) continue;
        agentHandle.X = Math.Max(display.Left-agentShown.X,Math.Min(display.Right-1-agentShown.X,agentHandle.X));
        agentHandle.Y = Math.Max(display.Top-agentShown.Y,Math.Min(display.Bottom-1-agentShown.Y,agentHandle.Y));
        break;
      }
      glideMs = duration;
      agentFrom = agentShown; agentTarget = new Native.Point(x, y); glideAt = now;
      if (click) rippleAt = now + glideMs;
      else if (!same) rippleAt = double.NegativeInfinity;
      UpdatePointer(255); SyncTimer();
    }
    void ForgetAgentPointer() { agentTarget = null; rippleAt = double.NegativeInfinity; }
    // Every point the backend reports. The overlay window comes forward again
    // once the assistant works outside it; the overlays then go back above it soon.
    void Reported(int x, int y, bool click) {
      if (shuttingDown || paused || !cursorIndicator || (!armed && (!progressAvailable || progress.IsPreview))) return;
      PointTo(x, y, click);
    }
    // Where the real pointer was last seen while it wears the assistant's shape, and when it last moved.
    Native.Point skinSeen; DateTime skinMovedAt = DateTime.MinValue;
    bool Moving() {
      double elapsed = breatheClock.Elapsed.TotalMilliseconds;
      bool ripple = !reducedMotion && elapsed - rippleAt < RippleMs;
      if (SkinWanted) {
        var now = DateTime.UtcNow;
        // The glow follows the real pointer closely while it moves; a still
        // pointer needs no frames at the screen's rate.
        Native.Point point;
        if (testMode && testPointerPoint.HasValue) point = testPointerPoint.Value;
        else if (!Native.GetCursorPos(out point)) return ripple;
        if (point.x != skinSeen.x || point.y != skinSeen.y) { skinSeen = point; skinMovedAt = now; }
        return ripple || (now - skinMovedAt).TotalMilliseconds < 200;
      }
      if (!agentTarget.HasValue) return false;
      return elapsed - glideAt < glideMs || ripple;
    }
    void UpdatePointer(byte alpha) {
      bool skin = SkinWanted;
      if (skin) CursorSkin.Apply(); else CursorSkin.Restore();
      // A quiet UIA write may have only a progress panel. Draw its target
      // without taking the real cursor or arming the global stop shortcut.
      if ((!armed && (!progressAvailable || progress.IsPreview)) || paused || !cursorIndicator) { HidePointer(); return; }
      double now = breatheClock.Elapsed.TotalMilliseconds;
      Native.Point point;
      if (skin) {
        if (testMode && testPointerPoint.HasValue) point = testPointerPoint.Value;
        else if (!Native.GetCursorPos(out point)) { HidePointer(); return; }
      } else {
        if (!agentTarget.HasValue && testMode && testPointerPoint.HasValue) PointTo(testPointerPoint.Value.x, testPointerPoint.Value.y, false);
        if (!agentTarget.HasValue) { HidePointer(); return; }
        agentShown = GlidePoint(glideMs==0 ? 1 : Math.Max(0,(now-glideAt)/glideMs));
        point = new Native.Point((int)Math.Round(agentShown.X), (int)Math.Round(agentShown.Y));
      }
      double r = (now - rippleAt) / RippleMs;
      float ripple = r >= 0 && r < 1 ? (reducedMotion ? .35f : (float)r) : -1;
      float breathe = reducedMotion ? .5f : (float)(.5 - .5 * Math.Cos(2 * Math.PI * (breatheClock.ElapsedMilliseconds % 2400) / 2400.0));
      cursorError = 0;
      if (pointer == null) { pointer = new PointerFrame(remoteVisible&&captureDepth==0); pointer.Update(point, alpha, ripple, breathe, !skin); pointer.Show(); }
      else pointer.Update(point, alpha, ripple, breathe, !skin);
    }
    // Before the process ends: the restore runs to its end at once.
    void HidePointer() { if (pointer != null) { pointer.Dispose(); pointer = null; } }
    void CloseProgress() {
      progressAvailable=false;
      if (!armed) { HidePointer(); ForgetAgentPointer(); }
      progressCloseWhenIdle=false;
      if(progress!=null){progress.Dispose();progress=null;}
      if(pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      SyncTimer();
    }
    // The overlay's lock button answers the user's own pointer only. The hook
    // runs only while a locked (or hover-unlocked) overlay is on screen.
    void TrackProgressPointer() {
      if(progress==null||progress.IsDisposed||!progress.IsHandleCreated)return;
      bool watching=progress.WantsPointer;
      if(watching&&pointerWatch==null)pointerWatch=new PointerWatch();
      else if(!watching&&pointerWatch!=null){pointerWatch.Dispose();pointerWatch=null;}
      if(!watching)return;
      Native.Point cursor,moved;
      if(testMode&&testOverlayCursor.HasValue)cursor=testOverlayCursor.Value;
      else if(!Native.GetCursorPos(out cursor))return;
      // The cursor must still be where the user's last local/remote move left it;
      // An automated move (SetCursorPos) breaks the match.
      bool userPointer=pointerWatch.Latest(out moved)&&Math.Abs(moved.x-cursor.x)<=2&&Math.Abs(moved.y-cursor.y)<=2;
      progress.TrackPointer(cursor,userPointer);
    }
    protected override void Dispose(bool disposing) {
      if (disposing && !shuttingDown) {
        shuttingDown = true; framesWanted = false; frameWake.Set(); cancel.Set(); timer.Stop(); timer.Dispose(); HideFrames(); HidePointer(); CursorSkin.Restore(); CloseProgress();
        if (inbox != null) inbox.Dispose();
        Microsoft.Win32.SystemEvents.DisplaySettingsChanged -= DisplaysChanged;
        Microsoft.Win32.SystemEvents.SessionSwitch -= SessionChanged;
        Microsoft.Win32.SystemEvents.UserPreferenceChanged -= PreferencesChanged;
        keyboard.Dispose();
        stopBus.Dispose();
        dispatcher.Dispose(); cancel.Dispose();
      }
      base.Dispose(disposing);
    }
  }

  // Independent progress window: never activates, captures input or arms Esc.
  // Per-pixel composition: the background can be translucent without fading text.
  // One physical-resolution surface also avoids opaque system scrollbars and DPI stretching.
  internal sealed class ProgressFrame : Form {
    sealed class ReadingLine { internal string text; internal bool heading; internal ReadingLine(string s,bool h){text=s;heading=h;} }
    readonly List<ReadingLine> lines=new List<ReadingLine>();
    internal string Content="";
    internal bool Locked=true;
    internal double BackgroundOpacity=.98;
    Font bodyFont,headingFont,titleFont,footerFont;
    string header="",subheader="",bodyText="",actionTurn=null,footer="";
    string[] headings=new string[0];
    bool followOutput=true,remoteVisible=true,configuredLocked=true,configured,presenting,draggingThumb,revealedResult,previewUnlocked,hoverUnlocked,hoverBlocked=true,sizing;
    // Resting the pointer on the lock button this long unlocks the window; it
    // locks again once the pointer has been away from the window this long.
    internal const int HoverUnlockMs=400,HoverRelockMs=1500;
    DateTime hoverSince=DateTime.MinValue,awaySince=DateTime.MinValue;
    float hoverFraction;
    // Sizes and positions this window reported itself, with when, so that their
    // echo from the settings never moves the window back (see Configure).
    readonly List<KeyValuePair<string,DateTime>> emitted=new List<KeyValuePair<string,DateTime>>();
    string geometry="",requestedPosition="";
    Rectangle requestedBounds;
    Rectangle[] testWorkAreas;
    bool placementPending;
    int paints,scrollY,wheelRemainder,dragOffset;
    float scale=1,testScale;
    Rectangle viewport,track,thumb;
    Form testBackdrop;
    Dictionary<string,object> baseline=new Dictionary<string,object>();
    readonly Action<Dictionary<string,object>,Dictionary<string,object>> changed;
    readonly Action closeRequested;
    int Px(float n){return (int)Math.Round(n*scale);}
    int LineHeight {get{return Math.Max(Px(20),(int)Math.Ceiling(bodyFont.GetHeight())+Px(2));}}
    int TotalHeight {get{return lines.Count*LineHeight;}}
    int MaxScroll {get{return Math.Max(0,TotalHeight-viewport.Height);}}
    internal ProgressFrame(Action<Dictionary<string,object>,Dictionary<string,object>> callback,Action onClose){
      changed=callback;closeRequested=onClose;AutoScaleMode=AutoScaleMode.None;FormBorderStyle=FormBorderStyle.None;
      ShowInTaskbar=false;TopMost=true;StartPosition=FormStartPosition.Manual;
      MinimumSize=new Size(240,160);MaximumSize=new Size(1600,1600);
      SetStyle(ControlStyles.UserPaint|ControlStyles.AllPaintingInWmPaint|ControlStyles.OptimizedDoubleBuffer|ControlStyles.ResizeRedraw,true);
      SetFonts(1);LayoutBody();
    }
    void SetFonts(float next){
      if(bodyFont!=null){bodyFont.Dispose();headingFont.Dispose();titleFont.Dispose();footerFont.Dispose();}
      scale=next;bodyFont=new Font("Microsoft YaHei UI",14.667f*scale,FontStyle.Regular,GraphicsUnit.Pixel);
      headingFont=new Font("Microsoft YaHei UI",14.667f*scale,FontStyle.Bold,GraphicsUnit.Pixel);
      titleFont=new Font("Microsoft YaHei UI",14*scale,FontStyle.Bold,GraphicsUnit.Pixel);
      footerFont=new Font("Microsoft YaHei UI",11.5f*scale,FontStyle.Regular,GraphicsUnit.Pixel);
    }
    void RefreshDpi(){
      float next=1;try{next=Native.GetDpiForWindow(Handle)/96f;}catch(EntryPointNotFoundException){}
      if(testScale>0)next=testScale;next=Math.Max(1,Math.Min(4,next));
      if(Math.Abs(next-scale)>.01f){SetFonts(next);LayoutBody();}
    }
    protected override bool ShowWithoutActivation {get{return true;}}
    protected override CreateParams CreateParams {get{var p=base.CreateParams;p.ExStyle|=0x80000|0x80|0x08000000;if(Locked)p.ExStyle|=0x20;return p;}}
    protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);RefreshDpi();Native.ApplyDisplayAffinity(this,remoteVisible);}
    protected override void OnShown(EventArgs e){base.OnShown(e);Present();}
    internal bool ClickThrough {get{return (Native.GetWindowLong(Handle,-20)&0x08000020)==0x08000020;}}
    static string TextValue(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return "";string s=Convert.ToString(v);return s.Length>1200?s.Substring(s.Length-1200):s;}
    static int NumberValue(Dictionary<string,object> data,string key,int fallback){object v;return data!=null&&data.TryGetValue(key,out v)?Convert.ToInt32(v):fallback;}
    internal void DisplayChanged(Rectangle[] syntheticWorkAreas) {
      testWorkAreas=syntheticWorkAreas;
      placementPending=true;
      ApplyPendingPlacement();
    }
    internal void ApplyPendingPlacement() {
      if(!placementPending||Adjusting)return;
      var primary=testWorkAreas!=null&&testWorkAreas.Length>0?testWorkAreas[0]:Native.PrimaryWorkArea();
      var bounds=OverlayPreview.ProgressBounds(requestedBounds,requestedPosition,primary,testWorkAreas??Native.ActiveDisplays(true));
      if(Bounds!=bounds)Bounds=bounds;
      placementPending=false;
      if(IsHandleCreated){RefreshDpi();Present();}
    }
    // Placement, DPI and lock callbacks can request paint during Configure.
    // Commit only the final surface, synchronously, before acknowledging it.
    bool updating,paintPending;
    internal void RefreshContent(Dictionary<string,object> settings,bool visible,bool enabled,Dictionary<string,object> data,string turnKey){
      updating=true;
      try {
        Configure(settings,visible);
        if(enabled)UpdateProgress(data,turnKey);
      } finally { updating=false; }
      if(paintPending)Present();
    }
    void Configure(Dictionary<string,object> settings,bool visible){
      int width=Math.Max(240,Math.Min(1600,NumberValue(settings,"progressOverlayWidth",360))),height=Math.Max(160,Math.Min(1600,NumberValue(settings,"progressOverlayHeight",240)));
      int x=NumberValue(settings,"progressOverlayX",80),y=NumberValue(settings,"progressOverlayY",80),opacity=NumberValue(settings,"progressOverlayOpacity",98);
      string position=TextValue(settings,"progressOverlayPosition");if(position=="")position="top-right";
      object v;bool locked=settings==null||!settings.TryGetValue("progressOverlayLocked",out v)||Convert.ToBoolean(v);
      string signature=width+","+height+","+x+","+y+","+position;
      baseline=new Dictionary<string,object>{{"progressOverlayWidth",width},{"progressOverlayHeight",height},{"progressOverlayX",x},{"progressOverlayY",y},{"progressOverlayPosition",position},{"progressOverlayLocked",locked}};
      if(signature!=geometry){
        // The settings echo each size or position this window reports, about
        // half a second later. An echo of an older report would move the window
        // back if the user has moved or resized it again since (the settings
        // keep the first of two quick reports); keep the window where it is and
        // report its current layout against the settings that just arrived.
        if(position=="custom"&&emitted.Exists(entry=>entry.Key==signature&&(DateTime.UtcNow-entry.Value).TotalSeconds<=10)){
          geometry=signature;
          if(!sizing&&requestedBounds!=new Rectangle(x,y,width,height))PublishLayout(requestedBounds);
        } else {
          requestedBounds=new Rectangle(x,y,width,height);requestedPosition=position;
          placementPending=true;ApplyPendingPlacement();geometry=signature;
        }
      }
      if(!configured||configuredLocked!=locked){SetLocked(locked,false);configuredLocked=locked;}
      configured=true;remoteVisible=visible;
      double nextOpacity=Math.Max(.2,Math.Min(1,opacity/100.0));
      if(BackgroundOpacity!=nextOpacity){BackgroundOpacity=nextOpacity;paintPending=true;}
      if(IsHandleCreated){Native.ApplyDisplayAffinity(this,visible);float previousScale=scale;RefreshDpi();if(previousScale!=scale)paintPending=true;}
    }
    internal bool IsPreview {get{return previewUnlocked;}}
    internal void BeginPreview(){previewUnlocked=true;SetLocked(false,false);}
    internal void EndPreview(){if(!previewUnlocked)return;previewUnlocked=false;SetLocked(configuredLocked,false);}
    // After any lock the pointer must leave the button before resting on it
    // unlocks again, so clicking the open padlock (or the shortcut) holds.
    internal void SetLocked(bool locked,bool notify){if(notify)previewUnlocked=false;hoverUnlocked=false;hoverBlocked=locked;hoverSince=awaySince=DateTime.MinValue;hoverFraction=0;ApplyLock(locked);if(notify)changed(new Dictionary<string,object>{{"progressOverlayLocked",locked}},new Dictionary<string,object>{{"progressOverlayLocked",configuredLocked}});}
    void ApplyLock(bool locked){Locked=locked;draggingThumb=false;Capture=false;if(IsHandleCreated){int style=Native.GetWindowLong(Handle,-20);Native.SetWindowLong(Handle,-20,locked?style|0x20:style&~0x20);Native.SetWindowPos(Handle,IntPtr.Zero,0,0,0,0,0x37);}LayoutBody();Present();}
    // Clicking the open padlock locks the window now. A temporary unlock (hover
    // or preview) just ends; a window unlocked in the settings saves the locked
    // state, as the lock shortcut does.
    void LockNow(){bool save=!configuredLocked;previewUnlocked=false;SetLocked(true,save);}
    internal bool WantsPointer {get{return Locked||hoverUnlocked;}}
    // True while the user is adjusting the window, which then stays until they are done.
    internal bool Adjusting {get{return hoverUnlocked||sizing||draggingThumb;}}
    Rectangle LockZone {get{return new Rectangle(Width-Px(32),0,Px(32),Px(34));}}
    Rectangle CloseZone {get{return new Rectangle(Width-Px(60),0,Px(28),Px(34));}}
    // The padlock in the top-right corner is the lock button. While the window
    // passes the mouse through, resting the user's own pointer on it for a
    // moment unlocks the window, so it can be moved and resized; once the
    // pointer has been away for a while it locks again. The saved lock setting
    // is not changed, and the assistant's own pointer moves never count (userPointer=false).
    internal void TrackPointer(Native.Point cursor,bool userPointer){
      if(IsDisposed)return;
      var now=DateTime.UtcNow;var at=new Point(cursor.x-Left,cursor.y-Top);
      if(Locked){
        bool over=LockZone.Contains(at);
        if(hoverBlocked){if(!over)hoverBlocked=false;return;}
        if(!(userPointer&&over)){if(hoverSince!=DateTime.MinValue){hoverSince=DateTime.MinValue;hoverFraction=0;Present();}return;}
        if(hoverSince==DateTime.MinValue)hoverSince=now;
        float fraction=(float)Math.Min(1,(now-hoverSince).TotalMilliseconds/HoverUnlockMs);
        if(fraction>=1){hoverSince=awaySince=DateTime.MinValue;hoverFraction=0;hoverUnlocked=true;ApplyLock(false);return;}
        if(fraction-hoverFraction>=.04f||hoverFraction==0){hoverFraction=Math.Max(.01f,fraction);Present();}
      } else if(hoverUnlocked){
        var near=new Rectangle(-Px(8),-Px(8),Width+Px(16),Height+Px(16));
        if(near.Contains(at)||sizing||draggingThumb){awaySince=DateTime.MinValue;return;}
        if(awaySince==DateTime.MinValue)awaySince=now;
        else if((now-awaySince).TotalMilliseconds>=HoverRelockMs)SetLocked(true,false);
      }
    }
    internal object HoverStatus(){var zone=LockZone;return new {unlocked=hoverUnlocked,preview=previewUnlocked,configuredLocked=configuredLocked,blocked=hoverBlocked,dwelling=hoverSince!=DateTime.MinValue,fraction=hoverFraction,away=awaySince!=DateTime.MinValue,sizing=sizing,lockZone=new{x=zone.X,y=zone.Y,width=zone.Width,height=zone.Height}};}
    internal void RequestClose(){closeRequested();}
    internal void EmitLayout(){
      requestedBounds=Bounds;requestedPosition="custom";
      PublishLayout(requestedBounds);
    }
    void PublishLayout(Rectangle bounds){
      var now=DateTime.UtcNow;string signature=bounds.Width+","+bounds.Height+","+bounds.Left+","+bounds.Top+",custom";
      emitted.RemoveAll(entry=>entry.Key==signature||(now-entry.Value).TotalSeconds>10);emitted.Add(new KeyValuePair<string,DateTime>(signature,now));
      changed(new Dictionary<string,object>{{"progressOverlayWidth",bounds.Width},{"progressOverlayHeight",bounds.Height},{"progressOverlayPosition","custom"},{"progressOverlayX",bounds.Left},{"progressOverlayY",bounds.Top},{"progressOverlayLocked",previewUnlocked||hoverUnlocked?configuredLocked:Locked}},baseline);
    }
    // The reading area holds whole lines only, so no line is ever cut in half
    // at its top or bottom edge. A locked window has no footer line.
    void LayoutBody(){
      if(bodyFont==null)return;
      int top=Px(actionTurn==null?39:60),lineHeight=LineHeight;
      int available=Math.Max(lineHeight,ClientSize.Height-top-(Locked?Px(8):Px(26)));
      viewport=new Rectangle(Px(12),top,Math.Max(24,ClientSize.Width-Px(36)),Math.Max(1,available/lineHeight)*lineHeight);
      lines.Clear();
      using(var image=new Bitmap(1,1))using(var g=Graphics.FromImage(image))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
        format.FormatFlags|=StringFormatFlags.MeasureTrailingSpaces;
        int widest=Math.Max(8,(int)(viewport.Width/Math.Max(1f,bodyFont.Size*.2f)));
        foreach(string paragraph in bodyText.Replace("\r","").Split('\n')){
          bool heading=Array.IndexOf(headings,paragraph)>=0;Font font=heading?headingFont:bodyFont;
          if(paragraph.Length==0){lines.Add(new ReadingLine("",false));continue;}
          int at=0;while(at<paragraph.Length){
            int lo=1,hi=Math.Min(paragraph.Length-at,widest),best=1;
            while(lo<=hi){int mid=(lo+hi)/2;float width=g.MeasureString(paragraph.Substring(at,mid),font,Int32.MaxValue,format).Width;if(width<=viewport.Width){best=mid;lo=mid+1;}else hi=mid-1;}
            // Keep surrogate pairs and ordinary Latin words together when wrapping.
            if(at+best<paragraph.Length&&best>1&&Char.IsHighSurrogate(paragraph[at+best-1]))best--;
            if(at+best<paragraph.Length&&best>1&&"，。！？；：、）】》…,.!?;:)".IndexOf(paragraph[at+best])>=0)best--;
            if(at+best<paragraph.Length&&Char.IsLetterOrDigit(paragraph[at+best])&&paragraph[at+best]<128){int space=paragraph.LastIndexOf(' ',at+best-1,best);if(space>at+best/2)best=space-at+1;}
            lines.Add(new ReadingLine(paragraph.Substring(at,best),heading));at+=best;
          }
        }
      }
      scrollY=followOutput?MaxScroll:Snap(Math.Min(scrollY,MaxScroll));LayoutScrollbar();
    }
    int Snap(int y){int lineHeight=Math.Max(1,LineHeight);return (int)Math.Round(y/(double)lineHeight)*lineHeight;}
    void LayoutScrollbar(){track=new Rectangle(Width-Px(16),viewport.Y,Px(6),viewport.Height);int height=Math.Min(track.Height,Math.Max(Px(26),(int)((long)track.Height*viewport.Height/Math.Max(1,TotalHeight))));thumb=new Rectangle(track.X,track.Y+(MaxScroll==0?0:(int)((long)(track.Height-height)*scrollY/MaxScroll)),track.Width,height);}
    void ScrollTo(int y){scrollY=Math.Max(0,Math.Min(MaxScroll,Snap(y)));followOutput=scrollY>=MaxScroll-2;LayoutScrollbar();Present();}
    protected override void OnResize(EventArgs e){base.OnResize(e);LayoutBody();Present();}
    protected override void OnLocationChanged(EventArgs e){base.OnLocationChanged(e);if(IsHandleCreated){RefreshDpi();Present();}}
    protected override void OnResizeEnd(EventArgs e){base.OnResizeEnd(e);if(!Locked)EmitLayout();}
    protected override void OnMouseDown(MouseEventArgs e){
      if(!Locked&&e.Button==MouseButtons.Left){if(LockZone.Contains(e.Location)){LockNow();return;}if(CloseZone.Contains(e.Location)){closeRequested();return;}if(e.X>=track.X-Px(6)&&e.Y>=track.Top&&e.Y<track.Bottom&&MaxScroll>0){if(thumb.Contains(e.Location)){draggingThumb=true;dragOffset=e.Y-thumb.Top;Capture=true;}else ScrollTo(scrollY+(e.Y<thumb.Top?-viewport.Height:viewport.Height));return;}}
      base.OnMouseDown(e);
    }
    protected override void OnMouseMove(MouseEventArgs e){if(draggingThumb&&!Locked)ScrollTo((int)((long)(e.Y-dragOffset-track.Top)*MaxScroll/Math.Max(1,track.Height-thumb.Height)));base.OnMouseMove(e);}
    protected override void OnMouseUp(MouseEventArgs e){draggingThumb=false;Capture=false;base.OnMouseUp(e);}
    protected override void OnMouseCaptureChanged(EventArgs e){if(!Capture)draggingThumb=false;base.OnMouseCaptureChanged(e);}
    protected override void WndProc(ref Message m){
      if(m.Msg==0x21){m.Result=new IntPtr(3);return;}
      if(m.Msg==0x020a){if(!Locked)ScrollWheel((short)(m.WParam.ToInt64()>>16));m.Result=IntPtr.Zero;return;}
      if(m.Msg==0x02e0){base.WndProc(ref m);RefreshDpi();Present();return;}
      if(m.Msg==0x0231)sizing=true;else if(m.Msg==0x0232)sizing=false;
      if(m.Msg==0x84){if(Locked){m.Result=new IntPtr(-1);return;}long value=m.LParam.ToInt64();int x=(short)(value&0xffff)-Left,y=(short)((value>>16)&0xffff)-Top;int edge=Px(6);if(x>=Width-Px(60)&&y<Px(34)){m.Result=new IntPtr(1);return;}int hit=y<edge?(x<edge?13:x>=Width-edge?14:12):y>=Height-edge?(x<edge?16:x>=Width-edge?17:15):x<edge?10:x>=Width-edge?11:y<Px(35)?2:1;m.Result=new IntPtr(hit);return;}
      base.WndProc(ref m);
    }
    static List<Dictionary<string,object>> Items(Dictionary<string,object> data,string key){
      var items=new List<Dictionary<string,object>>();object value;
      if(data==null||!data.TryGetValue(key,out value)||value==null||value is string)return items;
      var list=value as System.Collections.IEnumerable;if(list==null)return items;
      foreach(object item in list){var entry=item as Dictionary<string,object>;if(entry!=null)items.Add(entry);}
      return items;
    }
    static bool Flag(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return false;try{return Convert.ToBoolean(v);}catch(FormatException){return false;}}
    internal static long Whole(Dictionary<string,object> data,string key){object v;if(data==null||!data.TryGetValue(key,out v)||v==null)return 0;try{return Convert.ToInt64(v);}catch(FormatException){return 0;}catch(InvalidCastException){return 0;}catch(OverflowException){return 0;}}
    static string Shorten(string text,int limit){text=text.Trim();return text.Length>limit?"…"+text.Substring(text.Length-limit+1):text;}
    // The client renders Markdown, so plain text shows the same words without the
    // marks; paragraphs follow each other without blank lines in a small window.
    static readonly System.Text.RegularExpressions.Regex RxCodeFence=new System.Text.RegularExpressions.Regex(@"(?m)^[ \t]*```[^\n]*\n?",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxImage=new System.Text.RegularExpressions.Regex(@"!\[([^\]\n]*)\]\([^)\n]*\)",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxLink=new System.Text.RegularExpressions.Regex(@"\[([^\]\n]+)\]\([^)\n]*\)",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBold=new System.Text.RegularExpressions.Regex(@"(\*\*|__)(?=\S)(.+?)(?<=\S)\1",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxCode=new System.Text.RegularExpressions.Regex(@"`([^`\n]+)`",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxHeading=new System.Text.RegularExpressions.Regex(@"(?m)^[ \t]{0,3}#{1,6}[ \t]+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBullet=new System.Text.RegularExpressions.Regex(@"(?m)^([ \t]*)[-*+][ \t]+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static readonly System.Text.RegularExpressions.Regex RxBlankLines=new System.Text.RegularExpressions.Regex(@"\n[ \t]*(?:\n[ \t]*)+",System.Text.RegularExpressions.RegexOptions.Compiled);
    static string Readable(string text){
      text=(text??"").Replace("\r","");
      text=RxCodeFence.Replace(text,"");
      text=RxImage.Replace(text,match=>match.Groups[1].Value.Trim()==""?Words.Get("image"):Words.Format("imageNamed",match.Groups[1].Value.Trim()));
      text=RxLink.Replace(text,"$1");
      text=RxBold.Replace(text,"$2");
      text=RxCode.Replace(text,"$1");
      text=RxHeading.Replace(text,"");
      text=RxBullet.Replace(text,"$1• ");
      text=RxBlankLines.Replace(text,"\n");
      return text.Trim();
    }
    // When a task ends with a reply longer than the window, show the reply from
    // its first line (the result) rather than its last; a reader who scrolled
    // away keeps their place. The reply heading is kept from the update that
    // wrote it, so a language switch cannot hide it.
    string replyHeading="";
    void RevealResult(bool finished){
      if(!finished){revealedResult=false;return;}
      if(revealedResult||!followOutput)return;
      int at=-1;for(int i=lines.Count-1;i>=0;i--)if(lines[i].heading&&lines[i].text==replyHeading){at=i;break;}
      if(at<0)return;
      revealedResult=true;
      if(TotalHeight-at*LineHeight>viewport.Height){scrollY=Math.Min(MaxScroll,at*LineHeight);followOutput=false;LayoutScrollbar();}
    }
    // One heading per model step ("Step 3 · Scroll the page"), then the text the client
    // showed for that step. Older steps keep only their last lines; the current
    // step and the reply are shown in full.
    static string StepHeading(Dictionary<string,object> entry){
      var labels=new List<string>();
      foreach(var action in Items(entry,"actions")){string label=TextValue(action,"label");if(label!="")labels.Add(TextValue(action,"state")=="error"?Words.Format("actionError",label):label);}
      string step=TextValue(entry,"step");
      return labels.Count>0?Words.Format("stepActions",step,String.Join(Words.Get("listSeparator"),labels.ToArray())):Words.Format("stepHeading",step);
    }
    static string DoneHeaderKey(string step){long n;if(!long.TryParse(step,out n))return "headerDone";long a=Math.Abs(n),m10=a%10,m100=a%100;if(n==1)return "headerDoneOne";if(m10>=2&&m10<=4&&(m100<12||m100>14))return "headerDoneFew";return "headerDone";}
    void UpdateProgress(Dictionary<string,object> data,string turnKey){
      string oldHeader=header,oldSubheader=subheader;
      string status=TextValue(data,"status");
      string step=TextValue(data,"step");if(step==""||step=="0")step="1";
      long started=Whole(data,"startedAt"),ended=Whole(data,"endedAt");
      bool finished=ended>0&&(status=="done"||status=="failed"||status=="stopped");
      string took=started>0&&ended>=started?Words.Format("took",Math.Max(1,(long)Math.Round((ended-started)/1000.0))):"";
      if(finished)header=status=="done"?Words.Format(DoneHeaderKey(step),step,took):Words.Format(status=="failed"?"headerFailed":"headerStopped",step);
      else header=Words.Format("headerWorking",step,Words.Get(status=="thinking"?"statusThinking":status=="acting"?"statusActing":status=="replying"?"statusReplying":status=="stopped"?"statusStopped":"statusWorking"));
      // The service names each action; a bare tool name stands in for one it did not name.
      string action=TextValue(data,"action");if(action=="")action=TextValue(data,"tool");
      subheader=finished?"":action;
      replyHeading=Words.Get("replyHeading");
      var steps=Items(data,"steps");var text=new List<string>();var heads=new List<string>();
      Action<string> head=delegate(string value){text.Add(value);heads.Add(value);};
      var tasks=Items(data,"tasks");
      bool idle=Flag(data,"idle")||(finished&&status=="done"&&Flag(data,"implicit"));
      if(idle){header=Words.Get("browserIdle");subheader="";}
      else if(!finished&&status=="waiting"&&Flag(data,"implicit"))header=Words.Get("browserReady");
      if(tasks.Count>0){
        int active=0;
        foreach(var task in tasks){
          string name=TextValue(task,"name"),state=TextValue(task,"state"),label=TextValue(task,"label");
          if(state=="running")active++;
          string description=state=="closed"?Words.Get("browserClosed"):state=="blocked"?Words.Get("browserBlocked"):
            state=="error"?Words.Get("browserError"):state=="idle"?Words.Get("browserIdle"):label;
          string prefix=state=="blocked"||state=="error"?"! ":state=="running"?"● ":"· ";
          head(prefix+Shorten(name,21)+"  ·  "+description);
        }
        if(!finished&&status!="stopped"&&!idle)header=Words.Format("browserTasks",tasks.Count,active);
        subheader="";
      }else if(data!=null&&data.ContainsKey("brokerSteps")){
        foreach(var entry in Items(data,"brokerSteps")){
          string label=TextValue(entry,"label");
          if(label!="")head(TextValue(entry,"status")=="failed"?Words.Format("actionError",label):label);
        }
        string display=Readable(TextValue(data,"displayText"));
        if(display!="")text.Add(display);
      }else if(TextValue(data,"displayMode")=="summary"){
        // Summary mode: the AI summaries in order, newest last. Until the first
        // one arrives (or when the model is unavailable) the step names stand in.
        var summaries=Items(data,"summaries");string latest="";
        foreach(var item in summaries){string value=Readable(TextValue(item,"text"));if(value==""||value==latest)continue;head(Flag(item,"final")?Words.Get("summaryResult"):Words.Format("summaryStep",TextValue(item,"step")));text.Add(value);latest=value;}
        bool finalSummary=summaries.Count>0&&Flag(summaries[summaries.Count-1],"final");
        if(latest==""){
          foreach(var entry in steps)head(StepHeading(entry));
          string summaryStatus=TextValue(data,"summaryStatus");
          text.Add(Words.Get(summaryStatus=="unavailable"?"summaryUnavailable":finished?"summarizingResult":"summarizing"));
        }
        string reply=Readable(steps.Count>0?TextValue(steps[steps.Count-1],"reply"):TextValue(data,"reply"));
        if(finished&&!finalSummary&&reply!=""&&TextValue(data,"summaryStatus")!="working"){head(replyHeading);text.Add(reply);}
      } else if(steps.Count>0){
        int shown=Math.Max(0,steps.Count-12);
        for(int i=shown;i<steps.Count;i++){
          var entry=steps[i];bool current=i==steps.Count-1;head(StepHeading(entry));
          string reasoning=Readable(TextValue(entry,"reasoning")),reply=Readable(TextValue(entry,"reply"));
          if(reasoning!="")text.Add(current?reasoning:Shorten(reasoning,240));
          if(reply!=""){head(replyHeading);text.Add(reply);}
        }
      } else {
        string reasoning=Readable(TextValue(data,"reasoning")),reply=Readable(TextValue(data,"reply"));
        if(reasoning!=""){head(Words.Get("thinkingHeading"));text.Add(reasoning);}
        if(reply!=""){head(replyHeading);text.Add(reply);}
      }
      // Keep the action row until this turn finishes. Clear its text at once
      // while waiting, without moving the lines under a reader's pointer.
      bool hadActionRow=actionTurn!=null;
      if(finished||tasks.Count>0||actionTurn!=turnKey)actionTurn=null;
      if(subheader!="")actionTurn=turnKey;
      string nextBody=text.Count>0?String.Join("\n",text.ToArray()):Words.Get("waiting");
      bool reflow=hadActionRow!=(actionTurn!=null)||bodyText!=nextBody||!System.Linq.Enumerable.SequenceEqual(headings,heads);
      if(reflow){bodyText=nextBody;headings=heads.ToArray();LayoutBody();}
      int previousScroll=scrollY;
      RevealResult(finished);
      string nextFooter=FooterText();
      if(reflow||previousScroll!=scrollY||oldHeader!=header||oldSubheader!=subheader||footer!=nextFooter){
        Content=header+"\n"+subheader+"\n\n"+bodyText;paintPending=true;
      }
    }
    // A dark halo under light text keeps it readable when a bright page shows
    // through the translucent background.
    static void Shadowed(Graphics g,string text,Font font,Brush brush,Brush shadow,RectangleF where,StringFormat format,float offset){
      g.DrawString(text,font,shadow,new RectangleF(where.X+offset,where.Y+offset,where.Width,where.Height),format);g.DrawString(text,font,brush,where,format);
    }
    // The lock button stays in the top-right corner: a closed padlock while
    // the mouse passes through (a ring fills while the pointer rests on it),
    // an open one (click to lock) with Close beside it while unlocked.
    void DrawButtons(Graphics g,Pen closePen){
      float cx=Width-scale*19,cy=scale*18,r=scale*12;var disc=new RectangleF(cx-r,cy-r,2*r,2*r);
      using(var brush=new SolidBrush(Color.FromArgb(Locked?(hoverFraction>0?76:34):52,220,229,242)))g.FillEllipse(brush,disc);
      if(Locked&&hoverFraction>0)using(var ring=new Pen(Color.FromArgb(245,122,180,255),Math.Max(1.5f,scale*2))){g.DrawArc(ring,disc.X+scale,disc.Y+scale,disc.Width-2*scale,disc.Height-2*scale,-90,360*hoverFraction);}
      Color ink=Locked?Color.FromArgb(220,196,208,224):Color.FromArgb(245,238,242,248);
      float lift=Locked?0:scale*3;
      using(var pen=new Pen(ink,Math.Max(1f,scale*1.3f)))using(var fill=new SolidBrush(ink)){
        g.DrawArc(pen,cx-scale*3.5f,cy-scale*7-lift,scale*7,scale*9,180,180);
        if(lift>0)g.DrawLine(pen,cx-scale*3.5f,cy-scale*2.5f-lift,cx-scale*3.5f,cy-scale*2);
        using(var body=Frame.Rounded(new RectangleF(cx-scale*5.5f,cy-scale*2,scale*11,scale*8),Math.Max(1,scale*1.5f)))g.FillPath(fill,body);
      }
      if(!Locked){float x=Width-scale*46,y=scale*17.5f,d=scale*4.5f;g.DrawLine(closePen,x-d,y-d,x+d,y+d);g.DrawLine(closePen,x-d,y+d,x+d,y-d);}
    }
    string FooterText(){return Locked?"":Words.Get(hoverUnlocked?"hintUnlocked":previewUnlocked?"hintPreview":"hintAdjust");}
    Bitmap DrawSurface(){
      var image=new Bitmap(Math.Max(1,Width),Math.Max(1,Height),PixelFormat.Format32bppPArgb);
      using(var g=Graphics.FromImage(image)){
        g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.TextRenderingHint=TextRenderingHint.AntiAliasGridFit;
        using(var shape=Frame.Rounded(new RectangleF(.5f,.5f,Width-1,Height-1),Px(8)))using(var bg=new SolidBrush(Color.FromArgb((int)Math.Round(BackgroundOpacity*255),25,29,38)))using(var border=new Pen(Color.FromArgb(140,117,161,218),1)){g.FillPath(bg,shape);g.DrawPath(border,shape);}
        using(var fg=new SolidBrush(Color.FromArgb(255,246,247,250)))using(var muted=new SolidBrush(Color.FromArgb(245,185,198,216)))using(var shadow=new SolidBrush(Color.FromArgb(150,0,0,0)))using(var pen=new Pen(Color.FromArgb(235,203,216,232),Px(1.3f)))using(var format=(StringFormat)StringFormat.GenericTypographic.Clone()){
          format.FormatFlags|=StringFormatFlags.NoWrap|StringFormatFlags.MeasureTrailingSpaces;format.Trimming=StringTrimming.EllipsisCharacter;
          float halo=Math.Max(1f,scale*.75f);
          Shadowed(g,header,titleFont,fg,shadow,new RectangleF(Px(12),Px(10),Math.Max(10,Width-Px(Locked?52:68)),Px(24)),format,halo);
          DrawButtons(g,pen);
          if(subheader!="")Shadowed(g,subheader,footerFont,muted,shadow,new RectangleF(Px(12),Px(36),Math.Max(10,Width-Px(24)),Px(21)),format,halo);
          var clip=g.Save();g.SetClip(viewport);int first=scrollY/LineHeight,last=Math.Min(lines.Count,(scrollY+viewport.Height)/LineHeight+1);
          for(int i=first;i<last;i++){var line=lines[i];Font font=line.heading?headingFont:bodyFont;Brush brush=line.heading?muted:fg;float x=viewport.X,y=viewport.Y+i*LineHeight-scrollY;g.DrawString(line.text,font,shadow,new PointF(x+halo,y+halo),format);g.DrawString(line.text,font,brush,new PointF(x,y),format);}
          g.Restore(clip);
          if(!Locked)Shadowed(g,FooterText(),footerFont,muted,shadow,new RectangleF(Px(12),Height-Px(22),Math.Max(10,Width-Px(24)),Px(20)),format,halo);
        }
        // The translucent scrollbar appears only when there is more to read.
        if(MaxScroll>0){
          using(var shape=Frame.Rounded(track,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(32,220,229,242)))g.FillPath(brush,shape);
          using(var shape=Frame.Rounded(thumb,Math.Max(1,Px(3))))using(var brush=new SolidBrush(Color.FromArgb(112,220,229,242)))g.FillPath(brush,shape);
        }
      }return image;
    }
    void Present(){
      if(updating){paintPending=true;return;}
      if(presenting||!IsHandleCreated||IsDisposed||Width<1||Height<1)return;presenting=true;
      footer=FooterText();paintPending=false;
      try{using(var image=DrawSurface()){IntPtr dc=Native.CreateCompatibleDC(IntPtr.Zero),bitmap=image.GetHbitmap(Color.FromArgb(0)),previous=Native.SelectObject(dc,bitmap);try{var dest=new Native.Point(Left,Top);var origin=new Native.Point(0,0);var size=new Native.Size(Width,Height);var blend=new Native.Blend{op=0,flags=0,alpha=255,format=1};if(!Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref dest,ref size,dc,ref origin,0,ref blend,2))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not present progress overlay");paints++;}finally{Native.SelectObject(dc,previous);Native.DeleteObject(bitmap);Native.DeleteDC(dc);}}}finally{presenting=false;}
    }
    protected override void OnPaint(PaintEventArgs e){Present();}
    internal object ReadingStatus(){return new {scrollbar=true,position=scrollY,maximum=Math.Max(0,TotalHeight-1),page=viewport.Height,atBottom=scrollY>=MaxScroll-2,following=followOutput,text=bodyText,lineHeight=LineHeight,emPixels=bodyFont.Size,viewport=new{x=viewport.X,y=viewport.Y,width=viewport.Width,height=viewport.Height},resizeRedraw=GetStyle(ControlStyles.ResizeRedraw),paints=paints,dpiScale=scale,textAlpha=255,backgroundAlpha=(int)Math.Round(BackgroundOpacity*255),scrollbarTrackAlpha=MaxScroll>0?32:0,scrollbarThumbAlpha=MaxScroll>0?112:0,thumb=new{x=thumb.X,y=thumb.Y,width=thumb.Width,height=thumb.Height},wrappedLines=lines.Count};}
    internal void ScrollLines(int count){ScrollTo(scrollY+count*LineHeight);}
    internal void ScrollWheel(int delta){wheelRemainder+=delta;int notches=wheelRemainder/120;wheelRemainder%=120;if(notches!=0){int n=SystemInformation.MouseWheelScrollLines;ScrollTo(scrollY-notches*(n<0?viewport.Height:Math.Max(1,n)*LineHeight));}}
    internal int TestHitAt(int x,int y){return Native.SendMessage(Handle,0x0084,IntPtr.Zero,new IntPtr(((Top+y)&0xffff)<<16|((Left+x)&0xffff))).ToInt32();}
    internal void TestCloseClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(46))));}
    internal void TestLockClick(){Native.SendMessage(Handle,0x0201,new IntPtr(1),new IntPtr((Px(18)<<16)|(Width-Px(18))));}
    internal void TestResizeRedraw(bool enabled){SetStyle(ControlStyles.ResizeRedraw,enabled);}
    internal void TestDpi(float next){testScale=next;RefreshDpi();Present();}
    internal void TestScrollbar(int x,int y,int endY){OnMouseDown(new MouseEventArgs(MouseButtons.Left,1,x,y,0));OnMouseMove(new MouseEventArgs(MouseButtons.Left,0,x,endY,0));OnMouseUp(new MouseEventArgs(MouseButtons.Left,1,x,endY,0));}
    sealed class TestBackdrop : Form {protected override bool ShowWithoutActivation {get{return true;}}}
    internal void ShowTestBackdrop(){if(testBackdrop==null){testBackdrop=new TestBackdrop{FormBorderStyle=FormBorderStyle.None,ShowInTaskbar=false,TopMost=true,BackColor=Color.FromArgb(40,40,40),StartPosition=FormStartPosition.Manual,Bounds=new Rectangle(Left-4,Top-4,1000,900)};testBackdrop.Show();Native.KeepOnTop(Handle);}}
    internal object CaptureProgress(string path,bool screen){
      if(screen&&testBackdrop==null)throw new InvalidOperationException("Screen capture requires a synthetic backdrop");
      using(var bitmap=DrawSurface()){if(screen)using(var g=Graphics.FromImage(bitmap)){g.CompositingMode=CompositingMode.SourceCopy;g.CopyFromScreen(Left,Top,0,0,new Size(Width,Height));}int stray=0;for(int y=Px(8);y<Math.Min(Px(34),Height);y++)for(int x=Px(12);x<Width-Px(55);x++){Color c=bitmap.GetPixel(x,y);if(c.B-c.R>65&&c.B-c.G>20)stray++;}bitmap.Save(path,ImageFormat.Png);return new {strayHeaderPixels=stray,width=Width,height=Height};}
    }
    protected override void Dispose(bool disposing){if(disposing){if(testBackdrop!=null)testBackdrop.Dispose();if(bodyFont!=null){bodyFont.Dispose();headingFont.Dispose();titleFont.Dispose();footerFont.Dispose();}}base.Dispose(disposing);}
  }


  // A click-through window shows the blue glow at the last reported position.
  // Draw the triangle here only when Windows uses its own cursor shape.
  internal sealed class PointerFrame : Form {
    IntPtr dc, bitmap, previous;
    bool remoteVisible;
    // Geometry in 96-DPI units: the canvas holds the glow, with the tip (the
    // point the assistant works on) at Hot.
    internal const float Canvas = 96f, HotX = 46f, HotY = 44f;
    internal PointerFrame(bool visible) {
      remoteVisible=visible;
      AutoScaleMode = AutoScaleMode.None; FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds = new Rectangle(0,0,1,1);
      dc = Native.CreateCompatibleDC(IntPtr.Zero);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value=base.CreateParams; value.ExStyle|=0x80000|0x20|0x80|0x08000000; return value; }
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) {remoteVisible=visible;Native.ApplyDisplayAffinity(this,visible);}
    internal bool ClickThrough { get { return (Native.GetWindowLong(Handle,-20)&0x08080020)==0x08080020; } }
    internal bool CaptureExcluded { get { uint affinity; return Native.GetWindowDisplayAffinity(Handle,out affinity)&&affinity==0x11; } }
    internal static Rectangle LayoutForPoint(Native.Point point, Rectangle screen, float zoom) {
      int size=(int)Math.Ceiling(Canvas*zoom);
      return new Rectangle(point.x-(int)Math.Round(HotX*zoom),point.y-(int)Math.Round(HotY*zoom),size,size);
    }
    static float Zoom(Native.Point point) {
      uint dpiX=96,dpiY=96; try { if(Native.GetDpiForMonitor(Native.MonitorFromPoint(point,2),0,out dpiX,out dpiY)!=0)dpiX=96; } catch(EntryPointNotFoundException) { }
      return Math.Max(1f,Math.Min(3f,dpiX/96f));
    }
    // ripple: 0..1 while a click ring spreads, otherwise negative. breathe:
    // 0..1, the glow's slow pulse.
    // The picture is drawn again only when it changes; a move alone reuses it.
    string drawn=""; Native.Point placed; byte placedAlpha;
    internal bool RingVisible {get; private set;}
    internal int TipX {get{return placed.x;}}
    internal int TipY {get{return placed.y;}}
    internal void Update(Native.Point point, byte alpha, float ripple, float breathe, bool arrow) {
      float zoom=Zoom(point);
      string key=zoom+"|"+(ripple<0?-1:(int)(ripple*40))+"|"+(int)(breathe*24)+"|"+arrow;
      if(key==drawn&&bitmap!=IntPtr.Zero&&point.x==placed.x&&point.y==placed.y&&alpha==placedAlpha)return;
      placed=point;placedAlpha=alpha;
      if(key!=drawn||bitmap==IntPtr.Zero)using(var image=Draw(zoom,ripple,breathe,arrow)) {
        IntPtr next=image.GetHbitmap(Color.FromArgb(0));
        IntPtr selected=Native.SelectObject(dc,next);
        if(bitmap==IntPtr.Zero)previous=selected; else Native.DeleteObject(bitmap);
        bitmap=next;drawn=key;
      }
      var bounds=LayoutForPoint(point,Rectangle.Empty,zoom);
      var destination=new Native.Point(bounds.X,bounds.Y);var origin=new Native.Point(0,0);var size=new Native.Size(bounds.Width,bounds.Height);
      var blend=new Native.Blend { op=0,flags=0,alpha=alpha,format=1 };
      if(!Native.UpdateLayeredWindow(Handle,IntPtr.Zero,ref destination,ref size,dc,ref origin,0,ref blend,2))throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Could not present pointer indicator");
      RingVisible = ripple >= 0;
    }
    // The triangle in 96-DPI units from the tip: the left edge straight down
    // and the head leaning right like the Windows arrow, with a notched back.
    static readonly PointF[] Shape = { new PointF(1.2f,1.2f), new PointF(13.2f,11.6f), new PointF(5.7f,11.8f), new PointF(1.2f,17f) };
    internal static Bitmap Draw(float zoom, float ripple, float breathe, bool arrow = true) {
      int size=(int)Math.Ceiling(Canvas*zoom);
      var image=new Bitmap(size,size,PixelFormat.Format32bppPArgb);
      using(var g=Graphics.FromImage(image)) {
        g.Clear(Color.Transparent);g.SmoothingMode=SmoothingMode.AntiAlias;g.ScaleTransform(zoom,zoom);
        // The glow centres on the triangle's body, not its tip.
        float cx=HotX+6,cy=HotY+8,radius=34+4*breathe;
        using(var spot=new GraphicsPath()) {
          spot.AddEllipse(cx-radius,cy-radius,radius*2,radius*2);
          int core=(int)(150-30*breathe);
          using(var glow=new PathGradientBrush(spot)) {
            glow.InterpolationColors=new ColorBlend { Colors=new[] { Color.FromArgb(0,77,107,254), Color.FromArgb(core/2,77,107,254), Color.FromArgb(core,77,130,254) }, Positions=new[] { 0f, .5f, 1f } };
            g.FillPath(glow,spot);
          }
        }
        if(ripple>=0&&ripple<=1) {
          float r=5+20*ripple;
          using(var ring=new Pen(Color.FromArgb((int)(220*(1-ripple)),77,107,254),2f)) g.DrawEllipse(ring,HotX-r,HotY-r,r*2,r*2);
        }
        if(arrow)DrawTriangle(g,HotX,HotY);
      }
      return image;
    }
    // The triangle with its tip at (x, y), in 96-DPI units.
    internal static void DrawTriangle(Graphics g, float x, float y) {
      var points=Array.ConvertAll(Shape,p=>new PointF(x+p.X,y+p.Y));
      using(var path=new GraphicsPath()) {
        path.AddPolygon(points);
        using(var edge=new Pen(Color.White,4.4f) { LineJoin=LineJoin.Round }) g.DrawPath(edge,path);
        using(var fill=new SolidBrush(Color.FromArgb(255,21,23,28))) g.FillPath(fill,path);
        using(var soft=new Pen(Color.FromArgb(255,21,23,28),2.2f) { LineJoin=LineJoin.Round }) g.DrawPath(soft,path);
      }
    }
    protected override void Dispose(bool disposing) {
      if(dc!=IntPtr.Zero) { if(bitmap!=IntPtr.Zero){Native.SelectObject(dc,previous);Native.DeleteObject(bitmap);}Native.DeleteDC(dc);dc=IntPtr.Zero; }
      base.Dispose(disposing);
    }
  }

  // Under Foreground the Windows pointer itself becomes the assistant's triangle while
  // the assistant works: every standard cursor takes that shape. SPI_SETCURSORS gives
  // the user's own scheme back. A marker file lets the next helper undo a
  // skin left by a process that was killed before it could.
  internal static class CursorSkin {
    static readonly uint[] Ids = { 32512, 32513, 32514, 32515, 32516, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650, 32651 };
    internal static bool Simulated;
    internal static bool Applied { get; private set; }
    static string Marker { get { return System.IO.Path.Combine(System.IO.Path.GetTempPath(), "wcu-cursor-skin-" + WindowsIdentity.GetCurrent().User.Value + ".flag"); } }
    internal const float Canvas = 32f, Tip = 2f;
    internal static Bitmap DrawArrow(float zoom) {
      int size = (int)Math.Ceiling(Canvas * zoom);
      var image = new Bitmap(size, size, PixelFormat.Format32bppArgb);
      using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.ScaleTransform(zoom, zoom); PointerFrame.DrawTriangle(g, Tip, Tip); }
      return image;
    }
    static IntPtr Create(float zoom) {
      using (var image = DrawArrow(zoom)) {
        IntPtr icon = image.GetHicon();
        Native.IconInfo info;
        bool read = Native.GetIconInfo(icon, out info);
        Native.DestroyIcon(icon);
        if (!read) return IntPtr.Zero;
        int hot = (int)Math.Round((Tip + 1.2f) * zoom);
        info.icon = false; info.hotX = hot; info.hotY = hot;
        IntPtr cursor = Native.CreateIconIndirect(ref info);
        if (info.mask != IntPtr.Zero) Native.DeleteObject(info.mask);
        if (info.color != IntPtr.Zero) Native.DeleteObject(info.color);
        return cursor;
      }
    }
    internal static void Apply() {
      if (Applied) return;
      if (Simulated) { Applied = true; return; }
      float zoom = 1f; try { zoom = Math.Max(1f, Math.Min(3f, Native.GetDpiForSystem() / 96f)); } catch (EntryPointNotFoundException) { }
      IntPtr cursor = Create(zoom);
      if (cursor == IntPtr.Zero) return;
      try { System.IO.File.WriteAllText(Marker, System.Diagnostics.Process.GetCurrentProcess().Id.ToString()); } catch (Exception) { }
      Applied = true;
      foreach (var id in Ids) { IntPtr copy = Native.CopyIcon(cursor); if (copy != IntPtr.Zero && !Native.SetSystemCursor(copy, id)) Native.DestroyIcon(copy); }
      Native.DestroyIcon(cursor);
    }
    internal static void Restore() {
      if (!Applied) return;
      Applied = false;
      if (!Simulated) Reset();
    }
    static void Reset() {
      Native.SystemParametersInfoPointer(0x0057, 0, IntPtr.Zero, 0);
      try { System.IO.File.Delete(Marker); } catch (Exception) { }
    }
    internal static void RecoverLeftover() { try { if (System.IO.File.Exists(Marker)) Reset(); } catch (Exception) { } }
  }

  // The backend's pointer reports: a message-only window named after this
  // process. The backend posts each move and click to it, with the point in
  // screen pixels; posting never waits on this process.
  internal sealed class PointerInbox : NativeWindow, IDisposable {
    internal const int Move = 0x8051, Click = 0x8052;
    readonly Action<int,int,bool> report;
    internal PointerInbox(Action<int,int,bool> report) {
      this.report = report;
      CreateHandle(new CreateParams { Caption = "WCU-Pointer-" + System.Diagnostics.Process.GetCurrentProcess().Id, Parent = new IntPtr(-3) });
    }
    protected override void WndProc(ref Message message) {
      if (message.Msg == Move || message.Msg == Click) { report((int)message.WParam.ToInt64(), (int)message.LParam.ToInt64(), message.Msg == Click); return; }
      base.WndProc(ref message);
    }
    public void Dispose() { if (Handle != IntPtr.Zero) DestroyHandle(); }
  }

  // The edge glow, after the preview's CSS: a thin bright line, then two soft
  // Blue shadows falling off inward (6px + 28px blur, 10px + 80px).
  internal sealed class Frame : Form {
    internal static readonly Color BrandBlue = Color.FromArgb(77, 107, 254);
    readonly Rectangle rectangle;
    bool remoteVisible;
    IntPtr dc, bitmap, previous;
    internal Frame(Rectangle bounds, bool visible, float dpiScale) {
      remoteVisible=visible;rectangle = bounds; AutoScaleMode=AutoScaleMode.None;FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds=bounds;
      using (var image = DrawGlow(bounds.Width, bounds.Height, dpiScale)) bitmap = image.GetHbitmap(Color.FromArgb(0));
      dc = Native.CreateCompatibleDC(IntPtr.Zero); previous = Native.SelectObject(dc, bitmap);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value = base.CreateParams; value.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; return value; }
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) {remoteVisible=visible;Native.ApplyDisplayAffinity(this,visible);}
    internal Rectangle DisplayBounds {get{return rectangle;}}
    internal int Uploads {get;private set;}
    internal bool CaptureExcluded { get { uint affinity;return Native.GetWindowDisplayAffinity(Handle,out affinity)&&affinity==0x11; } }
    internal bool ClickThrough {get{return (Native.GetWindowLong(Handle,-20)&0x08080020)==0x08080020;}}
    internal void Present(byte alpha) {
      if (IsDisposed) return;
      var destination = new Native.Point(rectangle.X, rectangle.Y); var origin = new Native.Point(0,0);
      var size = new Native.Size(rectangle.Width,rectangle.Height);
      var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
      if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not present takeover overlay");
      Uploads++;
      shown = alpha;
    }
    // Breathing changes the opacity only; the full-screen picture stays.
    byte shown = 255;
    internal void Fade(byte alpha) {
      if (IsDisposed || !IsHandleCreated || alpha == shown) return;
      var blend = new Native.Blend { op=0, flags=0, alpha=alpha, format=1 };
      if (!Native.UpdateLayeredOpacity(Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, 0, ref blend, 2)) Present(alpha);
      shown = alpha;
    }
    // The standard normal distribution function (Abramowitz and Stegun 7.1.26).
    static double Normal(double x) {
      double z = Math.Abs(x) / Math.Sqrt(2), t = 1 / (1 + .3275911 * z);
      double erf = 1 - t * (.254829592 + t * (-.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.Exp(-z * z);
      return x >= 0 ? .5 * (1 + erf) : .5 * (1 - erf);
    }
    static float Scale(int width, float dpiScale) { return dpiScale > 0f ? dpiScale : Math.Max(1f, Math.Min(2f, width/1920f)); }
    internal static Bitmap DrawGlow(int width, int height, float dpiScale) {
      var image = new Bitmap(width,height,PixelFormat.Format32bppPArgb);
      using (var g = Graphics.FromImage(image)) { g.Clear(Color.Transparent); DrawGlow(g, width, height, Scale(width, dpiScale)); }
      return image;
    }
    static void DrawGlow(Graphics g, int width, int height, float scale) {
      g.CompositingMode = CompositingMode.SourceCopy;
      int limit = Math.Min(width, height) / 2;
      for (int i = 0; i < limit; i++) {
        double d = (i + .5) / scale;
        double soft = .22 * Normal((10 - d) / 40), sharp = .55 * Normal((6 - d) / 14);
        double blue = sharp + soft * (1 - sharp), line = d < 2 ? .9 : 0;
        double alpha = line + blue * (1 - line);
        if (alpha * 255 < 1) break;
        double r = (120 * line + BrandBlue.R * blue * (1 - line)) / alpha, gr = (150 * line + BrandBlue.G * blue * (1 - line)) / alpha, b = (255 * line + BrandBlue.B * blue * (1 - line)) / alpha;
        var color = Color.FromArgb((int)Math.Round(alpha * 255), (int)Math.Round(r), (int)Math.Round(gr), (int)Math.Round(b));
        using (var pen = new Pen(color,1)) g.DrawRectangle(pen,i,i,width-2*i-1,height-2*i-1);
      }
      g.CompositingMode = CompositingMode.SourceOver;
    }
    // Glow and banner together, as a still picture for tests and checks.
    internal static Bitmap Draw(int width, int height, string text, string position, float dpiScale = 0f, StopLabel hint = default(StopLabel), bool dark = false) {
      var image = new Bitmap(width,height,PixelFormat.Format32bppPArgb);
      float scale = Scale(width, dpiScale);
      using (var g = Graphics.FromImage(image))
      using (var font = Pill.NewFont(scale))
      using (var hintFont = Pill.NewHintFont(scale)) {
        g.Clear(Color.Transparent); DrawGlow(g, width, height, scale);
        g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        float pillWidth = Pill.Width(g, text, hint, font, hintFont, scale, width - 48 * scale), pillHeight = Pill.Height(font, scale);
        float x = (float)Math.Round((width - pillWidth) / 2), y = position == "bottom" ? height - pillHeight - Pill.Top * scale : Pill.Top * scale;
        Pill.Draw(g, text, hint, font, hintFont, x, y, pillWidth, scale, 1f, dark);
      }
      return image;
    }
    internal static GraphicsPath Rounded(RectangleF r,float radius) {
      var p=new GraphicsPath(); float d=radius*2;
      p.AddArc(r.X,r.Y,d,d,180,90);p.AddArc(r.Right-d,r.Y,d,d,270,90);p.AddArc(r.Right-d,r.Bottom-d,d,d,0,90);p.AddArc(r.X,r.Bottom-d,d,d,90,90);p.CloseFigure();return p;
    }
    protected override void Dispose(bool disposing) {
      if (dc!=IntPtr.Zero) { Native.SelectObject(dc,previous); Native.DeleteObject(bitmap); Native.DeleteDC(dc); dc=IntPtr.Zero; }
      base.Dispose(disposing);
    }
  }

  internal struct StopLabel {
    internal readonly string Keys, Text;
    internal StopLabel(string keys, string text) { Keys = keys; Text = text; }
  }

  // Both palettes use blue tones and share the same banner geometry.
  internal static class Pill {
    internal static bool WindowsAppUsesDarkTheme() {
      const string personalize = @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize";
      try {
        object value = Microsoft.Win32.Registry.GetValue(personalize, "AppsUseLightTheme", 1);
        return value is int && (int)value == 0;
      } catch (UnauthorizedAccessException) { return false; }
      catch (System.Security.SecurityException) { return false; }
      catch (System.IO.IOException) { return false; }
    }
    // CSS px, as in the preview: top 14, padding 8/20/8/16, a 1px border, an
    // 8px dot and a 10px gap, 15px bold text with 0.2px letter spacing.
    internal const float Top = 14f, PadY = 8f, PadLeft = 16f, PadRight = 20f, Dot = 8f, Gap = 10f, FontPx = 15f, Spacing = .2f;
    // In pixels: a bitmap made in this DPI-aware process takes the screen's
    // DPI, so a size in points would be scaled for DPI twice.
    // The preview drew the pill on a 1280-pixel-wide screen, so on a real
    // screen it grows with the screen's width: at least its CSS size (the
    // DPI scale), at most half again as large.
    internal static float ScreenScale(int screenWidth, float dpiScale) {
      float dpi = dpiScale > 0f ? dpiScale : 1f;
      return Math.Max(dpi, Math.Min(dpi * 1.5f, screenWidth / 1280f));
    }
    // Letters are drawn one at a time (for letter spacing). Grid fitting
    // moves each run up or down by what it holds: a lone "k" in Microsoft
    // YaHei UI Bold lands two pixels above the "e" beside it. Plain
    // anti-aliasing keeps every letter on one baseline, as a browser does.
    internal const TextRenderingHint Hinting = TextRenderingHint.AntiAlias;
    internal static Font NewFont(float scale) { return new Font("Microsoft YaHei UI", FontPx * scale, FontStyle.Bold, GraphicsUnit.Pixel); }
    // The shortcut is drawn in a keycap, followed by the localized stop label.
    internal const float HintFontPx = 13f, SepHeight = 14f, SepWidth = 1f, SepMargin = 2f;
    const float KeyHeight = 21f, KeyPad = 6f, KeyGap = 6f, KeyRadius = 4f;
    internal static Font NewHintFont(float scale) { return new Font("Microsoft YaHei UI", HintFontPx * scale, FontStyle.Regular, GraphicsUnit.Pixel); }
    static float KeyWidth(Graphics g, string keys, Font font, float scale, StringFormat format) {
      return g.MeasureString(keys, font, PointF.Empty, format).Width + 2 * KeyPad * scale;
    }
    static float HintWidth(Graphics g, StopLabel hint, Font hintFont, float scale) {
      if (String.IsNullOrEmpty(hint.Keys)) return 0f;
      using (var format = Typographic())
        return (2 * Gap + 2 * SepMargin + SepWidth + KeyGap) * scale
          + KeyWidth(g, hint.Keys, hintFont, scale, format)
          + g.MeasureString(hint.Text, hintFont, PointF.Empty, format).Width;
    }
    // A 1px CSS border is one device pixel below 200% (as Chromium draws it).
    internal static float Border(float scale) { return Math.Max(1f, (float)Math.Floor(scale)); }
    // Chromium's "line-height: normal": the font's ascent and descent, each
    // rounded to device pixels, with the baseline one ascent below the top.
    static float Ascent(Font font) { return font.Size * font.FontFamily.GetCellAscent(font.Style) / font.FontFamily.GetEmHeight(font.Style); }
    static float LineBox(Font font) { return (float)(Math.Round(Ascent(font)) + Math.Round(font.Size * font.FontFamily.GetCellDescent(font.Style) / font.FontFamily.GetEmHeight(font.Style))); }
    internal static float Height(Font font, float scale) { return (float)Math.Round(2 * PadY * scale + LineBox(font) + 2 * Border(scale)); }
    internal static float Width(Graphics g, string text, StopLabel hint, Font font, Font hintFont, float scale, float limit) {
      g.TextRenderingHint = Hinting;
      float fixedWidth = (PadLeft + Dot + Gap + PadRight) * scale + 2 * Border(scale) + HintWidth(g, hint, hintFont, scale);
      return (float)Math.Ceiling(fixedWidth + Math.Min(TextWidth(g, text, font, scale), Math.Max(48 * scale, limit - fixedWidth)));
    }
    static StringFormat Typographic() {
      return new StringFormat(StringFormat.GenericTypographic) { FormatFlags = StringFormatFlags.NoWrap | StringFormatFlags.NoClip | StringFormatFlags.MeasureTrailingSpaces };
    }
    // Each character (text element) with its advance.
    static List<KeyValuePair<string, float>> Glyphs(Graphics g, string text, Font font, StringFormat format) {
      var glyphs = new List<KeyValuePair<string, float>>();
      var each = System.Globalization.StringInfo.GetTextElementEnumerator(text);
      while (each.MoveNext()) { string element = each.GetTextElement(); glyphs.Add(new KeyValuePair<string, float>(element, g.MeasureString(element, font, PointF.Empty, format).Width)); }
      return glyphs;
    }
    // Right-to-left and joined scripts (Hebrew, Arabic, Indic, Thai and the
    // like) need the whole run shaped at once: drawn one character at a time
    // they come out reversed or unjoined. Such text is drawn whole, without
    // letter spacing.
    internal static bool Shaped(string text) {
      foreach (char c in text)
        if ((c >= 0x0590 && c <= 0x08FF) || (c >= 0x0900 && c <= 0x0DFF) || (c >= 0x0E00 && c <= 0x0EFF) || (c >= 0x0F00 && c <= 0x109F) ||
            (c >= 0x1780 && c <= 0x18AF) || (c >= 0xFB1D && c <= 0xFDFF) || (c >= 0xFE70 && c <= 0xFEFF) || c == 0x200D || c == 0x200F) return true;
      return false;
    }
    // CSS letter spacing goes after every character, the last one too.
    static float TextWidth(Graphics g, string text, Font font, float scale) {
      float total = 0;
      using (var format = Typographic()) {
        if (Shaped(text)) return g.MeasureString(text, font, PointF.Empty, format).Width;
        foreach (var glyph in Glyphs(g, text, font, format)) total += glyph.Value + Spacing * scale;
      }
      return total;
    }
    // dot: the dot's opacity, 0..1.
    // The dot pulses independently of the banner artwork.
    internal static void DrawDot(Graphics g, Font font, float x, float y, float scale, float dot) {
      float border = Border(scale), middle = y + Height(font, scale) / 2, size = Dot * scale;
      int alpha = (int)Math.Round(255 * Math.Max(0f, Math.Min(1f, dot)));
      if (alpha == 0) return;
      using (var fill = new SolidBrush(Color.FromArgb(alpha, 143, 166, 255)))
        g.FillEllipse(fill, x + border + PadLeft * scale, middle - size / 2, size, size);
    }
    internal static void Draw(Graphics g, string text, StopLabel hint, Font font, Font hintFont, float x, float y, float width, float scale, float dot, bool dark) {
      g.TextRenderingHint = Hinting;
      float border = Border(scale), height = Height(font, scale), middle = y + height / 2;
      using (var shape = Frame.Rounded(new RectangleF(x + border / 2, y + border / 2, width - border, height - border), (height - border) / 2)) {
        using (var fill = new SolidBrush(dark ? Color.FromArgb(29, 36, 55) : Color.FromArgb(242, 245, 255))) g.FillPath(fill, shape);
        using (var outline = new Pen(dark ? Color.FromArgb(68, 89, 148) : Color.FromArgb(211, 221, 255), border)) g.DrawPath(outline, shape);
      }
      DrawDot(g, font, x, y, scale, dot);
      float left = x + border + PadLeft * scale + Dot * scale + Gap * scale;
      // GDI+ puts the baseline one (unrounded) ascent below the box's top.
      float baseline = y + border + PadY * scale + (float)Math.Round(Ascent(font)), right = x + width - border - PadRight * scale;
      float hintWidth = HintWidth(g, hint, hintFont, scale);
      if (hintWidth > 0) {
        float sepX = right - hintWidth + (Gap + SepMargin) * scale, sepH = SepHeight * scale;
        using (var line = new SolidBrush(dark ? Color.FromArgb(69, 87, 136) : Color.FromArgb(201, 212, 251))) g.FillRectangle(line, (float)Math.Round(sepX), (float)Math.Round(middle - sepH / 2), Math.Max(1f, (float)Math.Round(SepWidth * scale)), (float)Math.Round(sepH));
        float hintX = sepX + (SepWidth + SepMargin + Gap) * scale;
        using (var format = Typographic()) {
          format.LineAlignment = StringAlignment.Center;
          float keyWidth = KeyWidth(g, hint.Keys, hintFont, scale, format);
          float keyHeight = KeyHeight * scale;
          var key = new RectangleF(hintX, middle - keyHeight / 2, keyWidth, keyHeight);
          using (var keyShape = Frame.Rounded(key, KeyRadius * scale))
          using (var fill = new SolidBrush(dark ? Color.FromArgb(40, 52, 82) : Color.FromArgb(229, 235, 255)))
          using (var outline = new Pen(dark ? Color.FromArgb(84, 106, 169) : Color.FromArgb(190, 204, 249), border))
          using (var ink = new SolidBrush(dark ? Color.FromArgb(209, 220, 255) : Color.FromArgb(48, 69, 151))) {
            g.FillPath(fill, keyShape);
            g.DrawPath(outline, keyShape);
            g.DrawString(hint.Keys, hintFont, ink, new RectangleF(key.X + KeyPad * scale, key.Y, key.Width, key.Height), format);
          }
          float labelX = key.Right + KeyGap * scale;
          using (var brush = new SolidBrush(dark ? Color.FromArgb(185, 200, 244) : Color.FromArgb(83, 106, 191)))
            g.DrawString(hint.Text, hintFont, brush, new RectangleF(labelX, y, right - labelX + hintFont.Size, height), format);
        }
        right -= hintWidth;
      }
      var box = new RectangleF(left, baseline - Ascent(font), Math.Max(1f, right - left + 1), LineBox(font) + 2);
      using (var brush = new SolidBrush(dark ? Color.FromArgb(103, 153, 254) : Frame.BrandBlue))
      using (var format = Typographic()) {
        bool shaped = Shaped(text);
        var glyphs = shaped ? null : Glyphs(g, text, font, format);
        float total = 0;
        if (shaped) total = g.MeasureString(text, font, PointF.Empty, format).Width;
        else foreach (var glyph in glyphs) total += glyph.Value + Spacing * scale;
        // Shape the whole run or trim long text with an ellipsis.
        if (shaped || total > box.Width + .5f) { format.Trimming = StringTrimming.EllipsisCharacter; format.FormatFlags &= ~StringFormatFlags.NoClip; g.DrawString(text, font, brush, box, format); return; }
        float at = left;
        foreach (var glyph in glyphs) { g.DrawString(glyph.Key, font, brush, new RectangleF(at, box.Y, glyph.Value + font.Size, box.Height), format); at += glyph.Value + Spacing * scale; }
      }
    }
  }

  // The pill in its own small window: it slides in from the screen edge and
  // fades in, then its dot pulses. Redrawing it never touches the glow.
  internal sealed class PillWindow : Form {
    internal const double SlideMs = 450, FadeMs = 350, PulseMs = 1800;
    readonly string text; readonly StopLabel hint;
    readonly bool bottom; readonly float scale;
    readonly int pillWidth, pillHeight;
    readonly DateTime shownAt = DateTime.UtcNow;
    readonly Font font, hintFont;
    bool remoteVisible, dark;
    IntPtr dc, bitmap, previous;
    internal PillWindow(Rectangle display, string text, StopLabel hint, string position, bool visible, float dpiScale, bool dark) {
      this.text = text; this.hint = hint; this.dark = dark; bottom = position == "bottom"; remoteVisible = visible;
      scale = Pill.ScreenScale(display.Width, dpiScale);
      font = Pill.NewFont(scale); hintFont = Pill.NewHintFont(scale);
      using (var probe = new Bitmap(1, 1)) using (var g = Graphics.FromImage(probe)) pillWidth = (int)Pill.Width(g, text, this.hint, font, hintFont, scale, display.Width - 48 * scale);
      pillHeight = (int)Pill.Height(font, scale);
      // From the screen edge to the pill's far side, so the slide never
      // reaches past this screen.
      int reach = (int)Math.Ceiling(Pill.Top * scale) + pillHeight + 2;
      AutoScaleMode = AutoScaleMode.None; FormBorderStyle = FormBorderStyle.None;
      ShowInTaskbar = false; TopMost = true; StartPosition = FormStartPosition.Manual;
      Bounds = new Rectangle(display.X + (display.Width - pillWidth) / 2 - 2, bottom ? display.Bottom - reach : display.Y, pillWidth + 4, reach);
      dc = Native.CreateCompatibleDC(IntPtr.Zero);
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var value = base.CreateParams; value.ExStyle |= 0x80000 | 0x20 | 0x80 | 0x08000000; return value; }
    }
    protected override void OnHandleCreated(EventArgs e) { base.OnHandleCreated(e); SetRemoteVisible(remoteVisible); }
    internal void SetRemoteVisible(bool visible) { remoteVisible = visible; Native.ApplyDisplayAffinity(this, visible); }
    internal bool CaptureExcluded { get { uint affinity; return Native.GetWindowDisplayAffinity(Handle, out affinity) && affinity == 0x11; } }
    internal bool ClickThrough { get { return (Native.GetWindowLong(Handle, -20) & 0x08080020) == 0x08080020; } }
    internal bool Sliding { get { return (DateTime.UtcNow - shownAt).TotalMilliseconds < SlideMs; } }
    // Frames come as often as the screen shows them, so nothing is drawn
    // again that would look the same: the dot's shade moves in 32 steps, and
    // once the pill rests its text is drawn once and only the dot after.
    const int DotSteps = 32;
    Bitmap still; string drawn = ""; byte presented;
    internal void SetDarkTheme(bool next) {
      if (dark == next) return;
      dark = next;
      if (still != null) { still.Dispose(); still = null; }
      drawn = ""; // The next frame uses the new palette, with no new slide-in.
    }
    internal void Present(byte alpha, long clockMs) {
      if (IsDisposed) return;
      double age = (DateTime.UtcNow - shownAt).TotalMilliseconds;
      double slide = Math.Min(1, age / SlideMs), eased = 1 - Math.Pow(1 - slide, 4), fade = Math.Min(1, age / FadeMs);
      int dot = (int)Math.Round(DotSteps * (1 - .65 * (.5 - .5 * Math.Cos(2 * Math.PI * (clockMs % (long)PulseMs) / PulseMs))));
      byte shown = (byte)Math.Round(alpha * fade);
      string key = (slide >= 1 ? "rest" : eased.ToString("R")) + "|" + dot;
      if (key == drawn && shown == presented && bitmap != IntPtr.Zero) return;
      if (key != drawn || bitmap == IntPtr.Zero) using (var image = Draw(eased, dot / (float)DotSteps, slide >= 1)) {
        IntPtr next = image.GetHbitmap(Color.FromArgb(0));
        IntPtr selected = Native.SelectObject(dc, next);
        if (bitmap == IntPtr.Zero) previous = selected; else Native.DeleteObject(bitmap);
        bitmap = next; drawn = key;
      }
      presented = shown;
      var destination = new Native.Point(Left, Top); var origin = new Native.Point(0, 0); var size = new Native.Size(Width, Height);
      var blend = new Native.Blend { op = 0, flags = 0, alpha = shown, format = 1 };
      if (!Native.UpdateLayeredWindow(Handle, IntPtr.Zero, ref destination, ref size, dc, ref origin, 0, ref blend, 2)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "Could not present takeover banner");
    }
    Bitmap Draw(double eased, float dot, bool resting) {
      float rest = bottom ? Height - Pill.Top * scale - pillHeight : Pill.Top * scale;
      float hidden = bottom ? Height + 2 : -pillHeight - 2, y = (float)(hidden + (rest - hidden) * eased);
      var image = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb);
      using (var g = Graphics.FromImage(image)) {
        g.Clear(Color.Transparent); g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
        if (!resting) { Pill.Draw(g, text, hint, font, hintFont, 2, y, pillWidth, scale, dot, dark); return image; }
        if (still == null) {
          still = new Bitmap(Width, Height, PixelFormat.Format32bppPArgb);
          using (var s = Graphics.FromImage(still)) {
            s.Clear(Color.Transparent); s.SmoothingMode = SmoothingMode.AntiAlias; s.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
            Pill.Draw(s, text, hint, font, hintFont, 2, rest, pillWidth, scale, 0f, dark);
          }
        }
        g.CompositingMode = CompositingMode.SourceCopy; g.DrawImageUnscaled(still, 0, 0);
        g.CompositingMode = CompositingMode.SourceOver; Pill.DrawDot(g, font, 2, rest, scale, dot);
      }
      return image;
    }
    protected override void Dispose(bool disposing) {
      if (dc != IntPtr.Zero) { if (bitmap != IntPtr.Zero) { Native.SelectObject(dc, previous); Native.DeleteObject(bitmap); } Native.DeleteDC(dc); dc = IntPtr.Zero; }
      if (disposing) { font.Dispose(); hintFont.Dispose(); if (still != null) { still.Dispose(); still = null; } }
      base.Dispose(disposing);
    }
  }
}
