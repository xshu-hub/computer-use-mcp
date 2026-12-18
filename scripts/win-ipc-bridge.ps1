param(
  [Parameter(Mandatory=$true)][ValidateSet('identity','probe-process','ensure-broker','connect','listen')][string]$Action,
  [ValidateSet('broker','control')][string]$Kind = 'broker',
  [ValidatePattern('^[a-f0-9]{32}$')][string]$IdentityKey,
  [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$')][string]$InstanceId,
  [ValidatePattern('^wcu-control-[a-f0-9]{16}-[A-Za-z0-9._-]{1,128}$')][string]$LegacyControlName,
  [ValidateRange(1,2147483647)][int]$ProcessId,
  [ValidatePattern('^win:[a-f0-9-]{36}$')][string]$PidNs,
  [ValidatePattern('^\d{1,20}$')][string]$ProcessStarted,
  [ValidateRange(2,37748736)][int]$MaxFrameBytes,
  [switch]$CoordinateLaunch,
  [ValidateRange(25,5000)][int]$ConnectMs = 5000
)
$ErrorActionPreference = 'Stop'
Import-Module "$PSHOME/Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false, $true)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false, $true)

$source = @'
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace WcuBroker {
  public static class Bridge {
    const int BrokerLimit = 36 * 1024 * 1024;
    const int ControlLimit = 256 * 1024;
    const int PairingsLimit = 1024 * 1024;
    const int AccessDenied = 5;
    const uint TokenQuery = 8;
    const uint QueryLimited = 0x1000;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex Envelope = new Regex(@"^\{""channelId"":""([a-f0-9]{32})"",""(?:reason"":""[-\w]+"","")?type"":""(message|close)""(?:,""value"":(.*))?\}$", RegexOptions.CultureInvariant);
    static readonly Regex PairingsRequest = new Regex(@"^\{""rid"":""([a-f0-9]{32})"",""type"":""read-pairings""\}$", RegexOptions.CultureInvariant);
    static readonly Regex OwnerRequest = new Regex(@"^\{""pid"":([1-9][0-9]{0,9}),""pidNs"":""(win:[0-9a-f-]{36})"",""processStarted"":""([0-9]{1,20})"",""rid"":""([a-f0-9]{32})"",""type"":""probe-control-owner""\}$", RegexOptions.CultureInvariant);

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes {
      public int Length;
      public IntPtr Descriptor;
      [MarshalAs(UnmanagedType.Bool)] public bool Inherit;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimit {
      public long ProcessTime, JobTime;
      public uint Flags;
      public UIntPtr MinWorkingSet, MaxWorkingSet;
      public uint ActiveProcessLimit;
      public UIntPtr Affinity;
      public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct IoCounters {
      public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimit {
      public BasicLimit Basic;
      public IoCounters Io;
      public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct JobAccounting {
      public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
      public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct FileInformation {
      public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh, VolumeSerial;
      public uint SizeHigh, SizeLow, LinkCount, IndexHigh, IndexLow;
    }
    sealed class Identity {
      public SecurityIdentifier Sid;
      public string Logon, Key;
      public uint Session;
      public string Json {
        get { return "{\"platform\":\"win32\",\"windowsSid\":\"" + Sid +
          "\",\"logonSessionId\":\"" + Logon + "\",\"sessionId\":" + Session + ",\"identityKey\":\"" + Key + "\"}"; }
      }
    }
    [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int kind, byte[] data, uint size, out uint used);
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, byte[] data, int size, out int used);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafePipeHandle CreateNamedPipe(string name, uint openMode, uint pipeMode, uint instances,
      uint outSize, uint inSize, uint timeout, ref SecurityAttributes attributes);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInformation info);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool WaitNamedPipe(string name, uint timeout);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit data, uint size);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint exit);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out JobAccounting info, uint length, out uint used);

    static Win32Exception LastError() { return new Win32Exception(Marshal.GetLastWin32Error()); }
    static byte[] TokenData(IntPtr token, int kind, int capacity) {
      byte[] data = new byte[capacity];
      uint used;
      if (!GetTokenInformation(token, kind, data, (uint)data.Length, out used)) throw LastError();
      return data;
    }
    static Identity TokenIdentity(WindowsIdentity token) {
      byte[] stats = TokenData(token.Token, 10, 56);
      var id = new Identity {
        Sid = token.User,
        Logon = BitConverter.ToUInt32(stats, 12).ToString("x8") + BitConverter.ToUInt32(stats, 8).ToString("x8"),
        Session = BitConverter.ToUInt32(TokenData(token.Token, 12, 4), 0)
      };
      if (id.Sid == null || id.Session == 0 || id.Session == UInt32.MaxValue) throw new UnauthorizedAccessException();
      string canonical = "{\"logonSessionId\":\"" + id.Logon + "\",\"sessionId\":" + id.Session + ",\"windowsSid\":\"" + id.Sid + "\"}";
      using (var sha = SHA256.Create()) {
        id.Key = BitConverter.ToString(sha.ComputeHash(Utf8.GetBytes(canonical)), 0, 16).Replace("-", "").ToLowerInvariant();
      }
      return id;
    }
    static Identity Current() { using (var token = WindowsIdentity.GetCurrent()) return TokenIdentity(token); }
    static Identity ProcessIdentity(uint pid) {
      IntPtr process = OpenProcess(QueryLimited, false, pid);
      if (process == IntPtr.Zero) throw LastError();
      try {
        IntPtr token;
        if (!OpenProcessToken(process, TokenQuery, out token)) throw LastError();
        try { using (var identity = new WindowsIdentity(token)) return TokenIdentity(identity); }
        finally { CloseHandle(token); }
      } finally { CloseHandle(process); }
    }
    static string PidNs() {
      var boot = new byte[64];
      int used;
      if (NtQuerySystemInformation(90, boot, boot.Length, out used) != 0 || used < 16) throw new IOException("Boot identity unavailable");
      var bytes = new byte[16];
      Array.Copy(boot, bytes, bytes.Length);
      return "win:" + new Guid(bytes).ToString("D");
    }
    static string Started(Process process) { return process.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(CultureInfo.InvariantCulture); }
    static string ProcessJson(Process process, string identityKey) {
      return "{\"pid\":" + process.Id + ",\"pidNs\":\"" + PidNs() + "\",\"processStarted\":\"" + Started(process) +
        "\",\"identityKey\":\"" + identityKey + "\"}";
    }
    // The compiled entry and the PowerShell entry share the same bridge.
    // Only the fixed argument forms used by the local runtime are accepted.
    static string ReadArg(string[] args, ref int index, string name, bool required = true) {
      if (index + 1 < args.Length && args[index] == name) {
        index += 2;
        return args[index - 1];
      }
      if (required) throw new ArgumentException("Missing " + name);
      return null;
    }
    static int ReadNumber(string[] args, ref int index, string name, int minimum, int maximum) {
      int value;
      if (!int.TryParse(ReadArg(args, ref index, name), NumberStyles.None, CultureInfo.InvariantCulture, out value) ||
          value < minimum || value > maximum) throw new ArgumentException("Invalid " + name);
      return value;
    }
    static void EndArgs(string[] args, int index) {
      if (index != args.Length) throw new ArgumentException("Unexpected IPC argument");
    }
    public static int Main(string[] args) {
      string action = null;
      try {
        var utf8 = new System.Text.UTF8Encoding(false);
        Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true });
        Console.SetError(new System.IO.StreamWriter(Console.OpenStandardError(), utf8) { AutoFlush = true });
        int next = 0;
        action = ReadArg(args, ref next, "-Action");
        if (action == "identity") {
          EndArgs(args, next);
          Console.Out.WriteLine(IdentityJson());
          return 0;
        }
        if (action == "secure-instances") {
          EndArgs(args, next);
          SecureInstancesDirectory(Environment.GetEnvironmentVariable("WCU_INSTANCES_ACL_PATH"), Current().Sid);
          return 0;
        }
        if (action == "process-start") {
          int pid = ReadNumber(args, ref next, "-ProcessId", 1, int.MaxValue);
          EndArgs(args, next);
          // Match the browser profile owner's UTC ticks, not the broker's FILETIME.
          try {
            using (var process = Process.GetProcessById(pid)) {
              if (!process.HasExited)
                Console.Out.WriteLine(process.StartTime.ToUniversalTime().Ticks.ToString(CultureInfo.InvariantCulture));
            }
          } catch (ArgumentException) { /* PID no longer present */ }
          return 0;
        }
        if (action == "probe-process") {
          int pid = ReadNumber(args, ref next, "-ProcessId", 1, int.MaxValue);
          string ns = ReadArg(args, ref next, "-PidNs");
          string start = ReadArg(args, ref next, "-ProcessStarted");
          EndArgs(args, next);
          if (!Regex.IsMatch(ns, @"\Awin:[a-f0-9-]{36}\z") || !Regex.IsMatch(start, @"\A[0-9]{1,20}\z"))
            throw new ArgumentException("Invalid process identity");
          Console.Out.WriteLine(Probe(pid, ns, start));
          return 0;
        }
        if (action == "ensure-broker") {
          string identity = ReadArg(args, ref next, "-IdentityKey");
          EndArgs(args, next);
          if (!Regex.IsMatch(identity, @"\A[a-f0-9]{32}\z")) throw new ArgumentException("Invalid endpoint");
          return Ensure(identity);
        }
        string kind = ReadArg(args, ref next, "-Kind");
        string key = ReadArg(args, ref next, "-IdentityKey");
        if ((kind != "broker" && kind != "control") || !Regex.IsMatch(key, @"\A[a-f0-9]{32}\z"))
          throw new ArgumentException("Invalid endpoint");
        if (action == "listen") {
          int limit = ReadNumber(args, ref next, "-MaxFrameBytes", 2, BrokerLimit);
          string instance = ReadArg(args, ref next, "-InstanceId", false);
          EndArgs(args, next);
          Listen(kind, key, instance, limit);
          return 0;
        }
        if (action == "connect") {
          int budget = ReadNumber(args, ref next, "-ConnectMs", 25, 5000);
          string instance = ReadArg(args, ref next, "-InstanceId", false);
          string legacy = ReadArg(args, ref next, "-LegacyControlName", false);
          bool coordinate = next < args.Length && args[next] == "-CoordinateLaunch";
          if (coordinate) next++;
          EndArgs(args, next);
          if (legacy != null && instance != null) throw new ArgumentException("Ambiguous endpoint");
          return Connect(kind, key, instance, budget, legacy, coordinate);
        }
        throw new ArgumentException("Unknown IPC action");
      } catch (Exception ex) {
        var reason = ex.GetBaseException();
        bool denied = reason is UnauthorizedAccessException ||
          (reason is Win32Exception && ((Win32Exception)reason).NativeErrorCode == AccessDenied);
        if (action == "ensure-broker") {
          try { Console.Out.Write("WCU_BROKER_LAUNCH:" + (denied ? "denied" : "failed") + "\n"); }
          catch (IOException) {}
        }
        if (denied) Console.Error.Write("WCU_IPC_DENIED\n");
        Console.Error.WriteLine(ex.Message);
        return 21;
      }
    }

    public static string IdentityJson() { return Current().Json; }
    public static string Probe(int pid, string ns, string start) {
      string actualNs = PidNs(), state = "unknown", actualStart = null;
      if (actualNs == ns) {
        try {
          using (var process = Process.GetProcessById(pid)) {
            if (process.HasExited) state = "dead";
            else {
              actualStart = Started(process);
              state = actualStart == start ? "alive" : "dead";
            }
          }
        } catch (ArgumentException) { state = "dead"; }
        catch (InvalidOperationException) { state = "unknown"; }
        catch (Win32Exception) { state = "unknown"; }
      }
      return "{\"state\":\"" + state + "\",\"pidNs\":\"" + actualNs + "\"" +
        (actualStart == null ? "" : ",\"processStarted\":\"" + actualStart + "\"") + "}";
    }

    static string PipeName(string kind, string key, string instance) {
      if (kind == "broker" && String.IsNullOrEmpty(instance)) return "wcu-broker-v1-" + key + BrokerSuffix();
      if (kind == "control" && !String.IsNullOrEmpty(instance) &&
          Regex.IsMatch(instance, @"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")) return "wcu-control-v1-" + key + "-" + instance;
      throw new UnauthorizedAccessException();
    }
    static string BrokerSuffix() {
      string scope = "";
      string root = Environment.GetEnvironmentVariable("WCU_BROKER_CONTROL_ROOT");
      if (!String.IsNullOrEmpty(root)) {
        string local = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        string standard = String.IsNullOrEmpty(local) ? "" : Path.Combine(local, "computer-use-mcp", "control");
        root = Path.GetFullPath(root).TrimEnd('\\').ToLowerInvariant();
        if (!String.Equals(root, standard, StringComparison.OrdinalIgnoreCase)) {
          using (var hash = SHA256.Create())
            scope = "-root-" + BitConverter.ToString(hash.ComputeHash(Utf8.GetBytes(root)), 0, 12).Replace("-", "").ToLowerInvariant();
        }
      }
      string value = Environment.GetEnvironmentVariable("WCU_TEST_NATIVE_FIXTURE") ?? "";
      if (Environment.GetEnvironmentVariable("NODE_ENV") != "test" || value.Length == 0) return scope;
      if (!Regex.IsMatch(value, @"\A[a-f0-9]{32}\z")) throw new UnauthorizedAccessException();
      return scope + "-test-" + value;
    }
    static string PipePath(string name) { return @"\\.\pipe\" + name; }
    static NamedPipeServerStream NewPipe(string name, Identity id, bool first) {
      var acl = new PipeSecurity();
      acl.SetAccessRuleProtection(true, false);
      acl.AddAccessRule(new PipeAccessRule(id.Sid, PipeAccessRights.FullControl, AccessControlType.Allow));
      byte[] descriptor = acl.GetSecurityDescriptorBinaryForm();
      var pin = GCHandle.Alloc(descriptor, GCHandleType.Pinned);
      try {
        var attributes = new SecurityAttributes {
          Length = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = pin.AddrOfPinnedObject()
        };
        const uint duplexOverlapped = 3 | 0x40000000;
        const uint rejectRemote = 8;
        SafePipeHandle handle = CreateNamedPipe(PipePath(name), duplexOverlapped | (first ? 0x80000u : 0), rejectRemote,
          255, 65536, 65536, 0, ref attributes);
        if (handle.IsInvalid) { var error = LastError(); handle.Dispose(); throw error; }
        return new NamedPipeServerStream(PipeDirection.InOut, true, false, handle);
      } finally { pin.Free(); }
    }
    static string ActualPeer(NamedPipeServerStream pipe, Identity id) {
      uint pid;
      if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out pid)) throw LastError();
      if (ProcessIdentity(pid).Key != id.Key) throw new UnauthorizedAccessException();
      bool same = false;
      pipe.RunAsClient(delegate {
        using (var token = WindowsIdentity.GetCurrent(true)) same = token != null && TokenIdentity(token).Key == id.Key;
      });
      if (!same) throw new UnauthorizedAccessException();
      using (var process = Process.GetProcessById(checked((int)pid))) return ProcessJson(process, id.Key);
    }

    // Enforce both UTF-8 and the full byte budget before constructing an
    // envelope. The JS protocol endpoint validates JSON and duplicate keys.
    sealed class FrameReader {
      readonly Stream stream;
      readonly int limit;
      readonly byte[] buffer = new byte[65536];
      int offset, length;
      public FrameReader(Stream source, int max) { stream = source; limit = max; }
      public string Read() {
        using (var line = new MemoryStream()) {
          while (true) {
            if (offset == length) {
              offset = 0;
              length = stream.Read(buffer, 0, buffer.Length);
              if (length == 0) {
                if (line.Length != 0) throw new IOException("Truncated IPC frame");
                return null;
              }
            }
            int lf = Array.IndexOf<byte>(buffer, 10, offset, length - offset);
            int count = (lf < 0 ? length : lf) - offset;
            if (line.Length + count + 1 > limit) throw new IOException("IPC frame exceeds limit");
            line.Write(buffer, offset, count);
            offset += count + (lf < 0 ? 0 : 1);
            if (lf >= 0) {
              if (line.Length == 0) throw new IOException("Empty IPC frame");
              return Utf8.GetString(line.GetBuffer(), 0, checked((int)line.Length));
            }
          }
        }
      }
    }
    static void WriteFrame(Stream stream, string line, int limit) {
      if (Utf8.GetByteCount(line) + 1 > limit) throw new IOException("IPC frame exceeds limit");
      byte[] bytes = Utf8.GetBytes(line + "\n");
      stream.Write(bytes, 0, bytes.Length);
      stream.Flush();
    }

    sealed class Listener : IDisposable {
      readonly Identity identity;
      readonly string name;
      readonly int max;
      readonly Stream read, output;
      readonly string controlRoot;
      readonly object gate = new object();
      readonly ConcurrentDictionary<string, NamedPipeServerStream> channels = new ConcurrentDictionary<string, NamedPipeServerStream>();
      readonly ConcurrentDictionary<string, Outbox> outgoing = new ConcurrentDictionary<string, Outbox>();
      NamedPipeServerStream accepting;
      int peers;
      volatile bool closed;

      sealed class Outbox {
        readonly BlockingCollection<string> messages = new BlockingCollection<string>(64);
        readonly object gate = new object();
        readonly int limit;
        int bytes;
        public readonly Task Pump;
        public Outbox(NamedPipeServerStream pipe, int max, Action close) {
          limit = max;
          Pump = Task.Factory.StartNew(delegate {
            try {
              foreach (string value in messages.GetConsumingEnumerable()) {
                WriteFrame(pipe, value, max);
                lock (gate) bytes -= Utf8.GetByteCount(value) + 1;
              }
            } catch (Exception) { /* a closed peer discards pending replies */ }
            finally { close(); }
          }, TaskCreationOptions.LongRunning);
        }
        public bool Send(string line) {
          int length = Utf8.GetByteCount(line) + 1;
          lock (gate) {
            if (messages.IsAddingCompleted || length > limit || bytes + length > 2 * limit || !messages.TryAdd(line)) return false;
            bytes += length;
            return true;
          }
        }
        public void Complete() { lock (gate) messages.CompleteAdding(); }
      }

      public Listener(Identity id, string pipe, int limit, Stream read, Stream output, NamedPipeServerStream first, string controlRoot = null) {
        identity = id; name = pipe; max = limit; this.read = read; this.output = output; accepting = first;
        this.controlRoot = controlRoot;
      }
      void Publish(string frame) {
        lock (output) WriteFrame(output, frame, max);
      }
      void PublishPairings(string rid, string bytes) {
        try { Publish("{\"type\":\"pairings\",\"rid\":\"" + rid + "\",\"bytes\":" + bytes + "}"); }
        catch (IOException) { /* the Broker has closed its pipe */ }
        catch (ObjectDisposedException) {}
      }
      void ReadPairingsRequest(string rid) {
        string bytes = "null";
        try { bytes = "\"" + Convert.ToBase64String(ReadPairings(controlRoot, identity.Sid)) + "\""; }
        catch (IOException) { /* access or file errors fail closed */ }
        catch (UnauthorizedAccessException) {}
        PublishPairings(rid, bytes);
      }
      bool TryProbeControlOwner(string line) {
        Match match = OwnerRequest.Match(line);
        if (!match.Success) return false;
        int pid;
        string result = "null";
        if (int.TryParse(match.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out pid)) {
          try { result = Probe(pid, match.Groups[2].Value, match.Groups[3].Value); }
          catch (Exception) { /* unknown: keep the descriptor and its token */ }
        }
        Publish("{\"type\":\"control-owner\",\"rid\":\"" + match.Groups[4].Value + "\",\"result\":" + result + "}");
        return true;
      }
      void Drop(string channel) {
        Outbox queue;
        if (outgoing.TryRemove(channel, out queue)) queue.Complete();
        NamedPipeServerStream pipe;
        if (channels.TryRemove(channel, out pipe)) pipe.Dispose();
      }
      void ReadClient(NamedPipeServerStream pipe) {
        string channel = Guid.NewGuid().ToString("N");
        bool registered = false;
        try {
          var reader = new FrameReader(pipe, max);
          string line;
          using (var watchdog = new Timer(_ => pipe.Dispose(), null, 5000, Timeout.Infinite)) line = reader.Read();
          if (line == null) return;
          string peer = ActualPeer(pipe, identity);
          lock (gate) {
            if (closed) return;
            channels.TryAdd(channel, pipe);
            outgoing.TryAdd(channel, new Outbox(pipe, max, () => Drop(channel)));
            registered = true;
          }
          Publish("{\"type\":\"open\",\"channelId\":\"" + channel + "\",\"peer\":" + peer + "}");
          do {
            Publish("{\"type\":\"message\",\"channelId\":\"" + channel + "\",\"value\":" + line + "}");
          } while ((line = reader.Read()) != null);
        } catch (Exception) { /* malformed or disconnected peers are isolated */ }
        finally {
          if (registered) {
            Drop(channel);
            try { Publish("{\"type\":\"close\",\"channelId\":\"" + channel + "\",\"reason\":\"eof\"}"); } catch (IOException) {}
          } else pipe.Dispose();
          Interlocked.Decrement(ref peers);
        }
      }
      void Accept() {
        try {
          while (!closed) {
            var pipe = accepting;
            pipe.WaitForConnection();
            lock (gate) {
              if (closed) return;
              accepting = NewPipe(name, identity, false);
              if (Interlocked.Increment(ref peers) > 128) {
                Interlocked.Decrement(ref peers);
                pipe.Dispose();
              } else Task.Factory.StartNew(() => ReadClient(pipe), TaskCreationOptions.LongRunning);
            }
          }
        } catch (Exception) {
          if (!closed) { Dispose(); read.Dispose(); }
        }
      }
      public void Run(FrameReader responseReader = null) {
        Task.Factory.StartNew(Accept, TaskCreationOptions.LongRunning);
        var reader = responseReader ?? new FrameReader(read, max);
        try {
          string line;
          while ((line = reader.Read()) != null) {
            if (controlRoot != null) {
              if (TryProbeControlOwner(line)) continue;
              Match pairing = PairingsRequest.Match(line);
              if (pairing.Success) { ReadPairingsRequest(pairing.Groups[1].Value); continue; }
            }
            Match match = Envelope.Match(line);
            if (!match.Success) throw new IOException("Invalid private IPC envelope");
            string channel = match.Groups[1].Value;
            Outbox queue;
            if (outgoing.TryGetValue(channel, out queue)) {
              if (match.Groups[2].Value == "close") queue.Complete();
              else if (!queue.Send(match.Groups[3].Value)) Drop(channel);
            }
          }
        } finally {
          var flush = new List<Task>();
          foreach (var queue in outgoing.Values) { queue.Complete(); flush.Add(queue.Pump); }
          try { Task.WaitAll(flush.ToArray(), 500); }
          finally { Dispose(); }
        }
      }
      public void Dispose() {
        lock (gate) {
          if (closed) return;
          closed = true;
          accepting.Dispose();
          foreach (string channel in channels.Keys) Drop(channel);
        }
      }
    }

    public static void Listen(string kind, string key, string instance, int requestedLimit) {
      Identity identity = Current();
      if (identity.Key != key) throw new UnauthorizedAccessException();
      string name = PipeName(kind, key, instance);
      int limit = kind == "broker" ? BrokerLimit : ControlLimit;
      if (requestedLimit > 0) limit = Math.Min(limit, requestedLimit);
      using (var listener = new Listener(identity, name, limit, Console.OpenStandardInput(), Console.OpenStandardOutput(), NewPipe(name, identity, true))) {
        using (var process = Process.GetCurrentProcess()) Console.Error.Write("WCU_IPC_OWNER:" + ProcessJson(process, identity.Key) + "\n");
        Console.Error.Write("WCU_IPC_READY\n");
        listener.Run();
      }
    }

    // Avoid starting a launcher in every frontend during a cold attach.
    // Coalesce cold starts until the first client reaches the pipe. This hint
    // never grants ownership: Ensure still arbitrates every broker launch.
    static Mutex ReserveLaunchHint(Identity identity) {
      var acl = new MutexSecurity();
      acl.SetAccessRuleProtection(true, false);
      acl.AddAccessRule(new MutexAccessRule(identity.Sid, MutexRights.FullControl, AccessControlType.Allow));
      bool created;
#if WCU_CORE
      var hint = MutexAcl.Create(false, @"Local\WCU-LaunchHint-v1-" + identity.Key + BrokerSuffix(), out created, acl);
#else
      var hint = new Mutex(false, @"Local\WCU-LaunchHint-v1-" + identity.Key + BrokerSuffix(), out created, acl);
#endif
      if (created) return hint;
      hint.Dispose();
      return null;
    }

    public static int Connect(string kind, string key, string instance, int budget, string legacyControlName, bool coordinateLaunch) {
      Identity identity = Current();
      if (!String.IsNullOrEmpty(key) && identity.Key != key) throw new UnauthorizedAccessException();
      string name = String.IsNullOrEmpty(legacyControlName) ? PipeName(kind, identity.Key, instance) : legacyControlName;
      if (!String.IsNullOrEmpty(legacyControlName) && (kind != "control" ||
          !Regex.IsMatch(name, @"^wcu-control-[a-f0-9]{16}-[A-Za-z0-9._-]{1,128}$"))) throw new UnauthorizedAccessException();
      var clock = Stopwatch.StartNew();
      bool warned = false, deferred = false;
      int wait = 25;
      Mutex hint = null;
      try {
        while (clock.ElapsedMilliseconds < budget) {
          // A busy broker can wake all waiting clients as soon as it accepts.
          // A missing pipe returns immediately and needs its own backoff.
          int remaining = Math.Max(1, budget - (int)clock.ElapsedMilliseconds);
          if (!WaitNamedPipe(PipePath(name), (uint)Math.Min(100, remaining))) {
            int error = Marshal.GetLastWin32Error();
            if (error == AccessDenied) throw new UnauthorizedAccessException();
            if (error != 2 && error != 121 && error != 231) throw new Win32Exception(error);
            if (error == 2 && !warned) {
              // Allow independent attempts after a bounded grace period if the
              // first frontend stalls. A terminated frontend releases its handle.
              if (coordinateLaunch && clock.ElapsedMilliseconds < Math.Min(1500, budget / 3)) {
                try { hint = ReserveLaunchHint(identity); }
                // A launch hint is optional. The broker election enforces access.
                catch (UnauthorizedAccessException) { coordinateLaunch = false; }
                catch (WaitHandleCannotBeOpenedException) { coordinateLaunch = false; }
              } else {
                coordinateLaunch = false;
              }
              if (!coordinateLaunch || hint != null) {
                Console.Error.Write("WCU_IPC_WAITING\n");
                warned = true;
              } else if (!deferred) {
                Console.Error.Write("WCU_IPC_LAUNCH_DEFERRED\n");
                deferred = true;
              }
            }
            if (error != 121) {
              int pause = error == 2 ? wait : 10;
              Thread.Sleep(Math.Min(pause, remaining));
              wait = Math.Min(100, 2 * wait + (Environment.TickCount & 15));
            }
            continue;
          }
          using (var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous, TokenImpersonationLevel.Impersonation)) {
            try { pipe.Connect(Math.Max(1, Math.Min(100, budget - (int)clock.ElapsedMilliseconds))); }
            catch (TimeoutException) { continue; }
            if (hint != null) { hint.Dispose(); hint = null; }
            uint pid;
            if (!GetNamedPipeServerProcessId(pipe.SafePipeHandle, out pid) || ProcessIdentity(pid).Key != identity.Key) throw new UnauthorizedAccessException();
            using (var process = Process.GetCurrentProcess()) Console.Error.Write("WCU_IPC_PEER:" + ProcessJson(process, identity.Key) + "\n");
            int limit = kind == "broker" ? BrokerLimit : ControlLimit;
            var stdinToPipe = Task.Factory.StartNew(delegate {
              try {
                var input = new FrameReader(Console.OpenStandardInput(), limit);
                string line;
                while ((line = input.Read()) != null) WriteFrame(pipe, line, limit);
              } catch (Exception) { /* EOF and pipe closure terminate both directions */ }
              finally { pipe.Dispose(); }
            }, TaskCreationOptions.LongRunning);
            try {
              var output = Console.OpenStandardOutput();
              var remote = new FrameReader(pipe, limit);
              string line;
              while ((line = remote.Read()) != null) WriteFrame(output, line, limit);
            } catch (IOException) {}
            catch (ObjectDisposedException) {}
            GC.KeepAlive(stdinToPipe);
            return 0;
          }
        }
        return 20;
      } finally { if (hint != null) hint.Dispose(); }
    }

    static string ValidPath(string input) {
      if (String.IsNullOrWhiteSpace(input) || !Path.IsPathRooted(input) ||
          input.IndexOfAny(new char[] { '\r', '\n', '\0', '"' }) >= 0 ||
          (!Regex.IsMatch(input, @"^[A-Za-z]:[\\/]") && !input.StartsWith(@"\\"))) throw new UnauthorizedAccessException();
      if (input.StartsWith(@"\\.\") || input.StartsWith(@"\\?\")) throw new UnauthorizedAccessException();
      return Path.GetFullPath(input);
    }
    // Same policy as secureInstancesDirectory in control-channel.mjs. This
    // directory already exists: never take ownership or follow a reparse point.
    static void SecureInstancesDirectory(string name, SecurityIdentifier sid) {
      if (String.IsNullOrEmpty(name) || !Path.IsPathRooted(name) ||
          !String.Equals(Path.GetFileName(name), "instances", StringComparison.OrdinalIgnoreCase))
        throw new ArgumentException("Invalid instances directory");
      var dir = new DirectoryInfo(name);
      if (!dir.Exists) PrivateDirectory(name, sid);
      dir.Refresh();
      if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0)
        throw new UnauthorizedAccessException("Invalid control instances directory");
      if (!sid.Equals(dir.GetAccessControl().GetOwner(typeof(SecurityIdentifier))))
        throw new UnauthorizedAccessException("The control instances directory belongs to a different user");
      var acl = new DirectorySecurity();
      acl.SetAccessRuleProtection(true, false);
      acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      dir.SetAccessControl(acl);
      var actual = dir.GetAccessControl();
      CheckAcl(actual, sid);
      var rules = actual.GetAccessRules(true, true, typeof(SecurityIdentifier));
      if (!actual.AreAccessRulesProtected || rules.Count != 1 || !sid.Equals(rules[0].IdentityReference))
        throw new UnauthorizedAccessException("The control directory ACL is not private");
    }

    static void PrivateDirectory(string name, SecurityIdentifier sid) {
      var acl = new DirectorySecurity();
      acl.SetOwner(sid);
      acl.SetAccessRuleProtection(true, false);
      acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
        InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      var dir = new DirectoryInfo(name);
      dir.Create(acl);
      dir.Refresh();
      if ((dir.Attributes & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
      CheckAcl(dir.GetAccessControl(), sid, true);
    }
    static void CheckAcl(FileSystemSecurity existing, SecurityIdentifier sid, bool allowDefaultOwner = false) {
      var owner = (SecurityIdentifier)existing.GetOwner(typeof(SecurityIdentifier));
      // Elevated Windows tokens can stamp BUILTIN\Administrators as the
      // default owner. The SID-only DACL below also applies for a filtered token.
      if (!sid.Equals(owner) && (!allowDefaultOwner || owner == null ||
          !owner.IsWellKnown(WellKnownSidType.BuiltinAdministratorsSid))) throw new UnauthorizedAccessException();
      foreach (FileSystemAccessRule rule in existing.GetAccessRules(true, true, typeof(SecurityIdentifier))) {
        if (rule.AccessControlType == AccessControlType.Allow && !sid.Equals(rule.IdentityReference)) throw new UnauthorizedAccessException();
      }
      if (existing is DirectorySecurity && !existing.AreAccessRulesProtected) throw new UnauthorizedAccessException();
    }
    static void CheckBrokerFiles(string control, Identity identity) {
      // Check the ancestry even when the broker directory does not exist yet.
      for (var ancestor = new DirectoryInfo(control); ancestor != null; ancestor = ancestor.Parent) {
        try {
          if ((File.GetAttributes(ancestor.FullName) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
        } catch (FileNotFoundException) {} catch (DirectoryNotFoundException) {}
      }
      string root = Path.Combine(control, "broker");
      PrivateDirectory(root, identity.Sid);
      string instance = Path.Combine(root, identity.Key);
      PrivateDirectory(instance, identity.Sid);
      foreach (string name in new string[] { Path.Combine(root, "frontend.key"), Path.Combine(instance, "management.token"),
          Path.Combine(instance, "broker-generation.json"), Path.Combine(instance, "ready.json") }) {
        try {
          if ((File.GetAttributes(name) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
          using (var file = new FileStream(name, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
            FileInformation info;
            if (!GetFileInformationByHandle(file.SafeFileHandle, out info) || info.LinkCount != 1 ||
                (info.Attributes & (uint)FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
            CheckAcl(file.GetAccessControl(), identity.Sid, true);
            if (Path.GetFileName(name) == "frontend.key" && file.Length != 32) throw new UnauthorizedAccessException();
          }
        } catch (FileNotFoundException) {}
      }
    }
    static void VerifyFallbackGeneration(string control, Identity identity) {
      var file = Path.Combine(control, "broker", identity.Key, "broker-generation.json");
      try {
        using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
          if (stream.Length > 8192) throw new IOException("Invalid Broker generation");
          Match record = Regex.Match(new StreamReader(stream, Utf8, false).ReadToEnd(),
            @"\A\{""brokerGeneration"":([1-9][0-9]*),""v"":1\}\n?\z");
          long generation;
          if (!record.Success || !Int64.TryParse(record.Groups[1].Value, out generation) || generation >= 9007199254740991L)
            throw new IOException("Invalid Broker generation");
        }
      } catch (FileNotFoundException) {}
    }

    static byte[] ReadPairings(string root, SecurityIdentifier sid) {
      string file = Path.Combine(root, "http-pairings.json");
      if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0 ||
          (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
      using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete)) {
        FileInformation info;
        if (!GetFileInformationByHandle(stream.SafeFileHandle, out info) || info.LinkCount != 1 ||
            (info.Attributes & (uint)FileAttributes.ReparsePoint) != 0) throw new UnauthorizedAccessException();
        CheckAcl(stream.GetAccessControl(), sid, true);
        if (stream.Length > PairingsLimit) throw new IOException("Pairings file exceeds the size limit");
        using (var bytes = new MemoryStream()) {
          var buffer = new byte[65536];
          int read;
          while ((read = stream.Read(buffer, 0, buffer.Length)) != 0) {
            if (bytes.Length + read > PairingsLimit) throw new IOException("Pairings file exceeds the size limit");
            bytes.Write(buffer, 0, read);
          }
          return bytes.ToArray();
        }
      }
    }
    static string Quote(string value) { return "\"" + value + "\""; }

    static string NodePath(string configured, string preferred, out bool nodeMode) {
      nodeMode = false;
      if (!String.IsNullOrEmpty(configured)) {
        string candidate = ValidPath(configured);
        if (!File.Exists(candidate) || !String.Equals(Path.GetExtension(candidate), ".exe", StringComparison.OrdinalIgnoreCase))
          throw new IOException("Configured Windows launcher does not exist");
        nodeMode = !String.Equals(Path.GetFileName(candidate), "node.exe", StringComparison.OrdinalIgnoreCase);
        return SupportsNode(candidate, nodeMode) ? candidate : throwConfigured();
      }
      if (!String.IsNullOrEmpty(preferred)) {
        string candidate = ValidPath(preferred);
        bool electron = Environment.GetEnvironmentVariable("WCU_BROKER_PREFERRED_NODE_MODE") == "1";
        if (File.Exists(candidate) && SupportsNode(candidate, electron)) { nodeMode = electron; return candidate; }
      }
      var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
      foreach (string entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
        string directory = entry.Trim().Trim('"');
        if (!Regex.IsMatch(directory, @"^[A-Za-z]:[\\/]")) continue;
        string candidate = Path.Combine(directory, "node.exe");
        if (visited.Add(candidate) && File.Exists(candidate) && SupportsNode(candidate, false)) return candidate;
      }
      return null;
    }
    static string throwConfigured() { throw new IOException("Configured Windows launcher does not support Node >= 22"); }
    static ProcessStartInfo LaunchInfo(string file, string arguments, bool nodeMode) {
      var options = new ProcessStartInfo(file, arguments) { UseShellExecute = false, CreateNoWindow = true,
        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
      options.EnvironmentVariables.Remove("NODE_OPTIONS");
      options.EnvironmentVariables.Remove("WCU_SETTINGS_JSON");
      options.EnvironmentVariables.Remove("ELECTRON_RUN_AS_NODE");
      if (nodeMode) options.EnvironmentVariables["ELECTRON_RUN_AS_NODE"] = "1";
      return options;
    }
    static bool SupportsNode(string file, bool nodeMode) {
      using (var child = Process.Start(LaunchInfo(file, "--version", nodeMode))) {
        if (!child.WaitForExit(1200)) {
          child.Kill();
          child.WaitForExit();
          throw new IOException("Windows launcher version probe timed out");
        }
        Match version = Regex.Match(child.StandardOutput.ReadToEnd().Trim(), @"^v(\d+)\.\d+\.\d+");
        return child.ExitCode == 0 && version.Success && Int32.Parse(version.Groups[1].Value) >= 22;
      }
    }

    public static int Ensure(string key) {
      var identity = Current();
      if (identity.Key != key) throw new UnauthorizedAccessException();
      string executable = Environment.GetEnvironmentVariable("WCU_BROKER_LAUNCHER_PATH");
      string entry = ValidPath(Environment.GetEnvironmentVariable("WCU_BROKER_ENTRY_PATH"));
      string control = ValidPath(Environment.GetEnvironmentVariable("WCU_BROKER_CONTROL_ROOT"));
      ValidPath(Environment.GetEnvironmentVariable("WCU_BROKER_NATIVE_CACHE"));
      if (!File.Exists(entry) || !String.Equals(Path.GetFileName(entry), "broker.mjs", StringComparison.OrdinalIgnoreCase) ||
        !Regex.IsMatch(control, @"^[A-Za-z]:[\\/]")) throw new UnauthorizedAccessException();
      string pipe = PipeName("broker", key, null);
      bool created, acquired = false;
      var acl = new MutexSecurity();
      acl.SetAccessRuleProtection(true, false);
      acl.AddAccessRule(new MutexAccessRule(identity.Sid, MutexRights.FullControl, AccessControlType.Allow));
      string mutexName = @"Local\WCU-Broker-v1-" + key + BrokerSuffix();
#if WCU_CORE
      using (var mutex = MutexAcl.Create(true, mutexName, out created, acl)) {
#else
      using (var mutex = new Mutex(true, mutexName, out created, acl)) {
#endif
        try {
          try { acquired = created || mutex.WaitOne(0); } catch (AbandonedMutexException) { acquired = true; }
          if (!acquired) { Console.Out.Write("WCU_BROKER_LAUNCH:running\n"); return 0; }
          // Reserve the pipe exclusively before declaring it absent. A name
          // collision or ACL failure is never a no-Node fallback.
          using (var first = NewPipe(pipe, identity, true)) {
            CheckBrokerFiles(control, identity);
            bool nodeMode;
            string node = NodePath(executable, Environment.GetEnvironmentVariable("WCU_BROKER_PREFERRED_NODE"), out nodeMode);
            if (node == null) {
              VerifyFallbackGeneration(control, identity);
              Console.Out.Write("WCU_BROKER_LAUNCH:no-node\n");
              return 19;
            }
            string bootstrap = new FrameReader(Console.OpenStandardInput(), 1024 * 1024).Read();
            if (String.IsNullOrEmpty(bootstrap) || bootstrap[0] != '{' || bootstrap[bootstrap.Length - 1] != '}') throw new IOException("Invalid bootstrap");
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw LastError();
            try {
              var limits = new ExtendedLimit();
              limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
              if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimit)))) throw LastError();
              using (var child = Process.Start(LaunchInfo(node, Quote(entry) + " --from-bridge", nodeMode))) {
                bool assigned = false;
                try {
                  // The child cannot start Broker until it receives bootstrap.
                  if (!AssignProcessToJobObject(job, child.Handle)) throw LastError();
                  assigned = true;
                  child.ErrorDataReceived += (sender, args) => {
                    if (!String.IsNullOrEmpty(args.Data) && Regex.IsMatch(args.Data, @"^WCU_[A-Z_0-9]+$")) {
                      try { Console.Error.WriteLine(args.Data); } catch (IOException) {}
                    }
                  };
                  child.BeginErrorReadLine();
                  Stream input = child.StandardInput.BaseStream, output = child.StandardOutput.BaseStream;
                  WriteFrame(input, bootstrap.Substring(0, bootstrap.Length - 1) + ",\"process\":" + ProcessJson(child, key) + "}", 1024 * 1024);
                  var reader = new FrameReader(output, BrokerLimit);
                  var ready = Task.Factory.StartNew<string>(() => reader.Read(), TaskCreationOptions.LongRunning);
                  if (!ready.Wait(12000) || ready.Result != "{\"type\":\"ready\"}") {
                    throw new IOException("Windows Broker did not become ready");
                  }
                  try {
                    Console.Out.Write("WCU_BROKER_LAUNCH:claimed\n");
                    Console.Out.Flush();
                  } catch (IOException) { /* the elected Broker outlives the startup caller */ }
                  using (var listener = new Listener(identity, pipe, BrokerLimit, output, input, first, control)) listener.Run(reader);
                  child.WaitForExit(1000);
                } finally {
                  if (assigned) TerminateJobObject(job, 1);
                  else if (!child.HasExited) child.Kill();
                  child.WaitForExit();
                  if (assigned) {
                    JobAccounting accounting;
                    uint used;
                    do {
                      if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf(typeof(JobAccounting)), out used)) throw LastError();
                      if (accounting.ActiveProcesses != 0) Thread.Sleep(20);
                    } while (accounting.ActiveProcesses != 0);
                  }
                }
              }
            } finally { CloseHandle(job); }
          }
        } finally { if (acquired) mutex.ReleaseMutex(); }
      }
      return 0;
    }
  }
}
'@

try {
  if ($PSVersionTable.PSEdition -eq 'Core') { $source = "#define WCU_CORE" + [Environment]::NewLine + $source }
  Add-Type -TypeDefinition $source -Language CSharp
  switch ($Action) {
    'identity' { [Console]::Out.WriteLine([WcuBroker.Bridge]::IdentityJson()) }
    'probe-process' { [Console]::Out.WriteLine([WcuBroker.Bridge]::Probe($ProcessId, $PidNs, $ProcessStarted)) }
    'ensure-broker' { exit [WcuBroker.Bridge]::Ensure($IdentityKey) }
    'connect' { exit [WcuBroker.Bridge]::Connect($Kind, $IdentityKey, $InstanceId, $ConnectMs, $LegacyControlName, [bool]$CoordinateLaunch) }
    'listen' { [WcuBroker.Bridge]::Listen($Kind, $IdentityKey, $InstanceId, $MaxFrameBytes) }
  }
} catch {
  $reason = $_.Exception.GetBaseException()
  $denied = $reason -is [UnauthorizedAccessException] -or ($reason -is [ComponentModel.Win32Exception] -and $reason.NativeErrorCode -eq 5)
  if ($Action -eq 'ensure-broker') {
    $status = if ($denied) { 'denied' } else { 'failed' }
    try { [Console]::Out.Write("WCU_BROKER_LAUNCH:$status" + [char]10) } catch {}
  }
  if ($denied) { [Console]::Error.Write("WCU_IPC_DENIED" + [char]10) }
  [Console]::Error.WriteLine($reason.Message)
  exit 21
}
