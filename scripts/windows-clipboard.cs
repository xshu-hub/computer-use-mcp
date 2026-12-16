using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;

// A private STA owns CF_UNICODETEXT until the recipient has requested it and
// released the clipboard. Restoring on a fixed delay can paste the user's old
// clipboard into a slow application instead of the requested text.
public sealed class WcuClipboardLease : IDisposable {
  static readonly HashSet<string> UnsafeDelayedFormats = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
    DataFormats.Bitmap,
    DataFormats.Dib,
    "Format17",
    DataFormats.MetafilePict,
    DataFormats.EnhancedMetafile,
    DataFormats.WaveAudio,
    DataFormats.Riff,
    DataFormats.FileDrop,
    "FileName",
    "FileNameW",
    DataFormats.Locale,
    DataFormats.Palette,
    DataFormats.PenData,
    DataFormats.SymbolicLink,
    DataFormats.Dif,
    DataFormats.Tiff,
    DataFormats.Serializable,
    "Object Descriptor",
    "Embed Source",
    "Embedded Object",
    "Link Source",
    "Link Source Descriptor",
    "Native",
    "OwnerLink",
    "Ole Private Data",
    "DataObject"
  };
  readonly string text;
  readonly bool restore;
  readonly string recoveryJournal;
  readonly uint expectedProcessId;
  readonly ManualResetEvent ready=new ManualResetEvent(false),finished=new ManualResetEvent(false);
  volatile Owner owner;
  Exception failure;
  volatile bool read,closing,pasteSent,pasteBarrierDone,nativePasteStarted,nativePasteCompleted;
  IntPtr pasteTarget;
  public bool Restored {get;private set;}
  public bool RestorationFailed {get;private set;}
  public bool NativePasteCompleted {get{return nativePasteCompleted;}}
  public long RequestWindow {get;private set;}
  public uint RequestProcessId {get;private set;}
  public bool IsCompleted {get{return finished.WaitOne(0);}}
  public WcuClipboardLease(string value,bool restoreClipboard,int targetProcessId) : this(value,restoreClipboard,targetProcessId,null) {}
  public WcuClipboardLease(string value,bool restoreClipboard,int targetProcessId,string journal){
    text=value;restore=restoreClipboard;expectedProcessId=(uint)targetProcessId;
    recoveryJournal=restoreClipboard ? journal : null;
    var thread=new Thread(Run){IsBackground=true,Name="WCU delayed clipboard"};
    thread.SetApartmentState(ApartmentState.STA);thread.Start();
    if(!ready.WaitOne(3000)){closing=true;throw new TimeoutException("Clipboard owner did not start");}
    if(failure!=null)throw new InvalidOperationException("Clipboard unavailable",failure);
  }
  public void MarkPasteSent(IntPtr targetWindowHandle){
    pasteTarget=targetWindowHandle;
    pasteSent=true;
    var form=owner;if(form!=null&&read)form.Poke();
  }
  public bool TryPasteNative(IntPtr targetWindowHandle){
    var name=new System.Text.StringBuilder(128);
    GetClassName(targetWindowHandle,name,name.Capacity);
    if(!System.Text.RegularExpressions.Regex.IsMatch(name.ToString(),@"^(Edit|RichEdit\w*|WindowsForms10\.EDIT\..*|WindowsForms10\.RichEdit\w*\..*)$",System.Text.RegularExpressions.RegexOptions.IgnoreCase))return false;
    uint pid;GetWindowThreadProcessId(targetWindowHandle,out pid);
    if(pid==0||pid!=expectedProcessId)return false;
    // Native edit controls finish WM_PASTE synchronously. This also confirms
    // completion when a clipboard monitor materialized the text first.
    pasteTarget=targetWindowHandle;
    // A timed-out synchronous message can still reach the edit. Keep this
    // lease's text available just as for a dispatched keyboard paste.
    nativePasteStarted=true;
    IntPtr result;
    if(SendMessageTimeout(targetWindowHandle,0x0302,IntPtr.Zero,IntPtr.Zero,0x0002,1500,out result)==IntPtr.Zero)
      throw new TimeoutException("COMPUTER_USE_PASTE_UNCONFIRMED: the native paste did not finish within 1.5 s and was not sent again; check the field before retrying.");
    nativePasteCompleted=true;pasteSent=true;
    var form=owner;if(form!=null)form.Poke();
    return true;
  }
  public bool Complete(int timeoutMs){
    if(!finished.WaitOne(timeoutMs))return false;
    if(failure!=null)throw new InvalidOperationException("Clipboard paste failed",failure);
    return read;
  }
  public void Dispose(){closing=true;var form=owner;if(form!=null)form.Poke();}
  void Run(){
    try{using(var form=new Owner(this))Application.Run(form);}
    catch(Exception error){failure=error;ready.Set();finished.Set();}
  }
  sealed class Owner:Form {
    readonly WcuClipboardLease lease;
    readonly System.Windows.Forms.Timer timer=new System.Windows.Forms.Timer();
    System.Windows.Forms.IDataObject previous;
    DateTime expires, closeDeadline;
    bool rendered;
    uint sequence;
    WcuClipboardRecovery recovery;
    internal Owner(WcuClipboardLease value){
      lease=value;ShowInTaskbar=false;FormBorderStyle=FormBorderStyle.None;Opacity=0;
      var handle=Handle;
      IntPtr originalOwner=GetClipboardOwner();
      uint snapshotSequence=GetClipboardSequenceNumber();
      bool originallyEmpty=CountClipboardFormats()==0;
      {
        // Preserve safe text/string formats before EmptyClipboard without forcing
        // heavy or hanging delayed OLE/GDI/stream renders from third-party owners.
        var original=Clipboard.GetDataObject();
        if(original!=null){
          var copy=new DataObject();
          foreach(string format in original.GetFormats(false)){
            if(UnsafeDelayedFormats.Contains(format))continue;
            try{
              if(!original.GetDataPresent(format,false))continue;
              object item=original.GetData(format,false);
              if(item is string)copy.SetData(format,false,item);
            }catch{}
          }
          if(copy.GetFormats(false).Length!=0)previous=copy;
        }
      }
      uint originalSequence=GetClipboardSequenceNumber();
      if(!String.IsNullOrEmpty(lease.recoveryJournal)&&snapshotSequence==originalSequence){
        var formats=new Dictionary<string,string>(StringComparer.Ordinal);
        if(previous!=null)foreach(string format in WcuClipboardRecovery.Formats)
          if(previous.GetDataPresent(format,false))formats.Add(format,(string)previous.GetData(format,false));
        if(formats.Count!=0||originallyEmpty)recovery=new WcuClipboardRecovery(lease.recoveryJournal,handle.ToInt64(),formats);
      }
      if(GetClipboardOwner()!=originalOwner)throw new InvalidOperationException("Clipboard changed while being preserved; no input sent");
      // Materializing another owner's delayed formats can itself increment
      // the sequence number. The preserved snapshot is complete now.
      bool opened=false;
      for(int attempt=0;attempt<50&&!lease.closing;attempt++){if(OpenClipboard(handle)){opened=true;break;}Thread.Sleep(10);}
      if(!opened)throw new InvalidOperationException("Clipboard is busy; no input sent");
      try{
        if(lease.closing)throw new OperationCanceledException("Clipboard preparation cancelled");
        if(GetClipboardSequenceNumber()!=originalSequence)throw new InvalidOperationException("Clipboard changed while being preserved; no input sent");
        if(!EmptyClipboard())throw new InvalidOperationException("Could not acquire clipboard ownership; no input sent");
        SetClipboardData(13,IntPtr.Zero);
        SetPrivacyFormat("ExcludeClipboardContentFromMonitorProcessing",1);
        SetPrivacyFormat("CanIncludeInClipboardHistory",0);
        SetPrivacyFormat("CanUploadToCloudClipboard",0);
        if(recovery!=null && !SetBytes(RegisterClipboardFormat(WcuClipboardRecovery.MarkerFormat),recovery.Marker))
          recovery=null;
      }finally{CloseClipboard();}
      sequence=GetClipboardSequenceNumber();
      if(GetClipboardOwner()==handle)SaveRecovery();
      expires=DateTime.UtcNow.AddSeconds(2);timer.Interval=10;timer.Tick+=Tick;timer.Start();
      lease.owner=this;lease.ready.Set();
    }
    static void SetPrivacyFormat(string name,int dwordValue){
      SetBytes(RegisterClipboardFormat(name),BitConverter.GetBytes(dwordValue));
    }
    static bool SetBytes(uint format,byte[] bytes){
      if(format==0)return false;
      IntPtr data=AllocateBytes(bytes);
      if(data==IntPtr.Zero)return false;
      if(SetClipboardData(format,data)!=IntPtr.Zero)return true;
      GlobalFree(data);
      return false;
    }
    static IntPtr AllocateBytes(byte[] bytes){
      IntPtr data=GlobalAlloc(0x42,new UIntPtr((uint)bytes.Length));
      if(data==IntPtr.Zero)return IntPtr.Zero;
      IntPtr ptr=GlobalLock(data);
      if(ptr==IntPtr.Zero){GlobalFree(data);return IntPtr.Zero;}
      try{Marshal.Copy(bytes,0,ptr,bytes.Length);}
      finally{GlobalUnlock(data);}
      return data;
    }
    void SaveRecovery(){
      if(recovery==null||sequence==0)return;
      try{recovery.Commit(sequence);}
      catch(Exception error) {
        if(!WcuClipboardRecovery.MaterialError(error))throw;
        recovery.Remove();
        recovery=null;
      }
    }
    protected override bool ShowWithoutActivation{get{return true;}}
    protected override void SetVisibleCore(bool value){base.SetVisibleCore(false);}
    void Finish(){
      if(recovery!=null){recovery.Remove();recovery=null;}
      lease.finished.Set();
    }
    protected override void OnFormClosed(FormClosedEventArgs e){
      if(lease.owner==this)lease.owner=null;
      Finish();
      base.OnFormClosed(e);
    }
    void Render(){
      if(rendered)return;
      IntPtr shared=GlobalAlloc(0x42,new UIntPtr((uint)((lease.text.Length+1)*2)));
      if(shared==IntPtr.Zero)throw new OutOfMemoryException();
      IntPtr destination=GlobalLock(shared);
      if(destination==IntPtr.Zero){GlobalFree(shared);throw new OutOfMemoryException();}
      try{byte[] bytes=System.Text.Encoding.Unicode.GetBytes(lease.text+"\0");Marshal.Copy(bytes,0,destination,bytes.Length);}
      finally{GlobalUnlock(shared);}
      if(SetClipboardData(13,shared)==IntPtr.Zero){GlobalFree(shared);throw new InvalidOperationException("Could not render clipboard text");}
      rendered=true;sequence=GetClipboardSequenceNumber();
      SaveRecovery();
    }
    protected override void WndProc(ref Message message){
      if(message.Msg==0x305&&message.WParam.ToInt32()==13){
        if(CancelledBeforeDispatch){message.Result=IntPtr.Zero;return;}
        // WM_RENDERFORMAT is sent with the reader's clipboard still open.
        // Do not call OpenClipboard here.
        IntPtr requester=GetOpenClipboardWindow();uint reader;GetWindowThreadProcessId(requester,out reader);
        lease.RequestWindow=requester.ToInt64();lease.RequestProcessId=reader;
        try{Render();}catch(Exception error){lease.failure=error;Finish();BeginInvoke((Action)(()=>Close()));message.Result=IntPtr.Zero;return;}
        // Clipboard monitors can render before the target receives Ctrl+V.
        // If the requester cannot be identified as the target, keep this
        // text instead of restoring unrelated old data on that signal.
        lease.read=reader!=0&&reader==lease.expectedProcessId;
        if(lease.read&&lease.pasteSent)Poke();
        message.Result=IntPtr.Zero;return;
      }
      base.WndProc(ref message);
    }
    internal void Poke(){if(IsHandleCreated&&!IsDisposed)try{BeginInvoke((Action)(()=>Tick(this,EventArgs.Empty)));}catch(InvalidOperationException){}}
    bool CancelledBeforeDispatch {
      get{return (lease.closing||DateTime.UtcNow>=expires)&&!lease.pasteSent&&!lease.nativePasteStarted;}
    }
    void Tick(object sender,EventArgs e){
      try{
        bool own=GetClipboardOwner()==Handle;
        if(!own){Finish();Close();return;}
        var now=DateTime.UtcNow;
        bool timeout=lease.closing||now>=expires;
        if(!timeout&&!lease.nativePasteCompleted&&!(lease.read&&lease.pasteSent))return;
        if(timeout&&closeDeadline==default(DateTime))closeDeadline=now.AddMilliseconds(500);
        if(lease.read&&lease.pasteSent&&!lease.nativePasteCompleted&&!lease.pasteBarrierDone&&!timeout){
          lease.pasteBarrierDone=true;
          if(lease.pasteTarget!=IntPtr.Zero){
            IntPtr dummy;
            SendMessageTimeout(lease.pasteTarget,0x0000,IntPtr.Zero,IntPtr.Zero,0x0002,250,out dummy);
            SendMessageTimeout(lease.pasteTarget,0x0000,IntPtr.Zero,IntPtr.Zero,0x0002,250,out dummy);
          }
        }
        // Taking the lock proves a slow reader has closed its clipboard.
        if(!OpenClipboard(Handle)){
          if(timeout&&now>=closeDeadline){lease.RestorationFailed=true;Close();}
          return;
        }
        bool canRestore=false, cleared=false;
        try{
          if(GetClipboardOwner()==Handle){
            if(CancelledBeforeDispatch){
              canRestore=GetClipboardSequenceNumber()==sequence;
              if(canRestore&&previous==null){cleared=EmptyClipboard();canRestore=false;}
            }else{
              if(!rendered)Render();
              canRestore=(lease.read||lease.nativePasteCompleted)&&lease.restore&&GetClipboardSequenceNumber()==sequence;
            }
          }
        }finally{CloseClipboard();}
        if(canRestore&&GetClipboardOwner()==Handle&&GetClipboardSequenceNumber()==sequence){if(previous!=null)Clipboard.SetDataObject(previous,true);else Clipboard.Clear();lease.Restored=true;}
        if(cleared)lease.Restored=true;
        Finish();Close();
      }catch(Exception error){if(lease.read||lease.nativePasteCompleted)lease.RestorationFailed=true;else lease.failure=error;Finish();Close();}
    }
    protected override void Dispose(bool disposing){if(disposing){if(recovery!=null)recovery.Remove();timer.Stop();timer.Dispose();}base.Dispose(disposing);}
    internal static bool ReplaceRecovered(Dictionary<string,string> formats){
      var prepared=new Dictionary<uint,IntPtr>();
      try{
        foreach(var item in formats){
          uint format=item.Key==DataFormats.UnicodeText?13u:RegisterClipboardFormat(item.Key);
          if(format==0)return false;
          byte[] bytes=(format==13?Encoding.Unicode:Encoding.UTF8).GetBytes(item.Value+"\0");
          IntPtr data=AllocateBytes(bytes);
          if(data==IntPtr.Zero)return false;
          prepared.Add(format,data);
        }
        if(!EmptyClipboard())return false;
        bool restored=true;
        foreach(uint format in new List<uint>(prepared.Keys)){
          if(SetClipboardData(format,prepared[format])!=IntPtr.Zero)prepared.Remove(format);
          else restored=false;
        }
        SetPrivacyFormat("ExcludeClipboardContentFromMonitorProcessing",1);
        SetPrivacyFormat("CanIncludeInClipboardHistory",0);
        SetPrivacyFormat("CanUploadToCloudClipboard",0);
        return restored;
      }finally{
        foreach(var handle in prepared.Values)GlobalFree(handle);
      }
    }
  }
  public static string Recover(string journal){
    return WcuClipboardRecovery.Recover(journal,(record,formats)=>{
      using(var window=new NativeWindowOwner()){
        bool opened=false;
        for(int attempt=0;attempt<25;attempt++){
          if(OpenClipboard(window.Handle)){opened=true;break;}
          Thread.Sleep(10);
        }
        if(!opened)return "busy";
        try{
          uint sequence=GetClipboardSequenceNumber();
          var owner=GetClipboardOwner();
          uint ownerPid=0;
          if(owner!=IntPtr.Zero)GetWindowThreadProcessId(owner,out ownerPid);
          // After TerminateProcess Windows can detach the HWND. The exact
          // sequence and the private-format nonce still bind the old write.
          if(!record.Matches(sequence,owner.ToInt64(),ownerPid,ReadMarker()))return "unowned";
          return Owner.ReplaceRecovered(formats)? "restored" : "unavailable";
        }finally{CloseClipboard();}
      }
    });
  }
  sealed class NativeWindowOwner:NativeWindow,IDisposable {
    internal NativeWindowOwner(){CreateHandle(new CreateParams{Parent=new IntPtr(-3)});}
    public void Dispose(){DestroyHandle();}
  }
  static byte[] ReadMarker(){
    uint format=RegisterClipboardFormat(WcuClipboardRecovery.MarkerFormat);
    if(format==0)return null;
    IntPtr data=GetClipboardData(format);
    if(data==IntPtr.Zero||GlobalSize(data).ToUInt64()<16)return null;
    IntPtr source=GlobalLock(data);
    if(source==IntPtr.Zero)return null;
    try{var marker=new byte[16];Marshal.Copy(source,marker,0,marker.Length);return marker;}
    finally{GlobalUnlock(data);}
  }
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern int CountClipboardFormats();
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format,IntPtr data);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardOwner();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr GetOpenClipboardWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint processId);
  [DllImport("user32.dll")] static extern uint GetClipboardSequenceNumber();
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window,System.Text.StringBuilder name,int count);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("user32.dll",SetLastError=true)] static extern IntPtr SendMessageTimeout(IntPtr hWnd,uint Msg,IntPtr wParam,IntPtr lParam,uint fuFlags,uint uTimeout,out IntPtr lpdwResult);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags,UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr memory);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr memory);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr memory);
}

// A committed file is both recovery ledger and encrypted backup. A staging
// file is never a recovery candidate, even if a process dies during Replace.
public sealed class WcuClipboardRecovery {
  internal const string MarkerFormat="WCU private clipboard lease v1";
  internal static readonly string[] Formats={ DataFormats.UnicodeText, DataFormats.Html, DataFormats.Rtf, DataFormats.CommaSeparatedValue };
  const int MaxBytes=1024*1024;
  const string Suffix=".clipboard";
  static readonly TimeSpan Lifetime=TimeSpan.FromMinutes(5);
  static readonly System.Text.RegularExpressions.Regex JournalName=new System.Text.RegularExpressions.Regex(
    @"^([1-9][0-9]*)-([1-9][0-9]*)-([1-9][0-9]*)\.json$",System.Text.RegularExpressions.RegexOptions.CultureInvariant);
  readonly string journal,file;
  readonly Guid id=Guid.NewGuid();
  readonly Dictionary<string,string> previous=new Dictionary<string,string>(StringComparer.Ordinal);
  readonly long owner,created=DateTime.UtcNow.Ticks;
  readonly int pid,session;
  readonly long started;

  public byte[] Marker {get{return id.ToByteArray();}}
  public WcuClipboardRecovery(string journal,long owner,Dictionary<string,string> previous){
    this.journal=Path.GetFullPath(journal);
    file=this.journal+Suffix;
    this.owner=owner;
    using(var process=Process.GetCurrentProcess()){
      pid=process.Id;started=process.StartTime.ToFileTimeUtc();session=process.SessionId;
    }
    foreach(var format in Formats){
      string value;
      if(previous.TryGetValue(format,out value)&&value!=null)this.previous.Add(format,value);
    }
  }
  static byte[] Entropy(Guid id,uint sequence){
    return Encoding.ASCII.GetBytes("wcu-clipboard-recovery-v1:"+id.ToString("N")+":"+sequence.ToString(System.Globalization.CultureInfo.InvariantCulture));
  }
  static bool BoundJournal(string journal,int pid,long started){
    var match=JournalName.Match(Path.GetFileName(journal));
    int journalPid;long journalStart;
    return match.Success&&Int32.TryParse(match.Groups[1].Value,out journalPid)&&journalPid==pid&&
      Int64.TryParse(match.Groups[2].Value,out journalStart)&&journalStart==started;
  }
  static SecurityIdentifier User(){
    using(var identity=WindowsIdentity.GetCurrent())return identity.User;
  }
  static FileSecurity PrivateFile(){
    var user=User();
    var security=new FileSecurity();
    security.SetOwner(user);
    security.SetAccessRuleProtection(true,false);
    security.AddAccessRule(new FileSystemAccessRule(user,FileSystemRights.FullControl,AccessControlType.Allow));
    return security;
  }
  static void CheckPrivate(FileStream stream){
#if WCU_CLIPBOARD_CORE
    var security=FileSystemAclExtensions.GetAccessControl(stream);
#else
    var security=stream.GetAccessControl();
#endif
    var user=User();
    if(!user.Equals(security.GetOwner(typeof(SecurityIdentifier))))throw new UnauthorizedAccessException();
    foreach(FileSystemAccessRule rule in security.GetAccessRules(true,true,typeof(SecurityIdentifier)))
      if(rule.AccessControlType==AccessControlType.Allow&&!user.Equals(rule.IdentityReference))throw new UnauthorizedAccessException();
  }
  internal static bool MaterialError(Exception error){
    return error is IOException||error is UnauthorizedAccessException||error is CryptographicException||
      error is ArgumentException||error is System.ComponentModel.Win32Exception||error is InvalidOperationException||
      error is FormatException||error is OverflowException;
  }
  public void Commit(uint sequence){
    if(sequence==0||owner==0||!BoundJournal(journal,pid,started))throw new IOException("Invalid clipboard lease identity");
    byte[] bytes;
    using(var plain=new MemoryStream()){
      var writer=new BinaryWriter(plain,Encoding.UTF8);
      writer.Write(Path.GetFileName(journal));
      writer.Write(pid);writer.Write(started);writer.Write(session);writer.Write(owner);writer.Write(created);
      writer.Write(previous.Count);
      foreach(var item in previous){
        if(item.Value.Length>MaxBytes/2)throw new IOException("Clipboard recovery material exceeds its size limit");
        writer.Write(item.Key);writer.Write(item.Value);
        if(plain.Length>MaxBytes-4096)throw new IOException("Clipboard recovery material exceeds its size limit");
      }
      bytes=plain.ToArray();
    }
    byte[] cipher;
    try{cipher=ProtectedData.Protect(bytes,Entropy(id,sequence),DataProtectionScope.CurrentUser);}
    finally{Array.Clear(bytes,0,bytes.Length);}
    string staged=file+".tmp";
#if WCU_CLIPBOARD_CORE
    using(var stream=FileSystemAclExtensions.Create(new FileInfo(staged),FileMode.CreateNew,FileSystemRights.Write,FileShare.None,4096,FileOptions.None,PrivateFile())){
#else
    using(var stream=new FileStream(staged,FileMode.CreateNew,FileSystemRights.Write,FileShare.None,4096,FileOptions.None,PrivateFile())){
#endif
      var writer=new BinaryWriter(stream);
      writer.Write(id.ToByteArray());writer.Write(sequence);writer.Write(cipher);
      stream.Flush(true);
    }
    if(File.Exists(file))File.Replace(staged,file,null);
    else File.Move(staged,file);
  }
  static void DeleteMaterial(string file){
    try{File.Delete(file);}
    catch(Exception error){if(!MaterialError(error))throw;}
  }
  public void Remove(){DeleteMaterial(file+".tmp");DeleteMaterial(file);}
  public static void Sweep(string directory){
    foreach(string file in Directory.EnumerateFiles(directory,"*.clipboard*")){
      string name=Path.GetFileName(file);
      int suffix=name.IndexOf(Suffix,StringComparison.Ordinal);
      if(suffix<0||!JournalName.IsMatch(name.Substring(0,suffix)))continue;
      if(name.Substring(suffix)==Suffix+".tmp" ||
        name.Substring(suffix)==Suffix && DateTime.UtcNow-File.GetCreationTimeUtc(file)>=Lifetime)DeleteMaterial(file);
    }
  }
  static bool ConfirmDead(int pid,long started){
    try{
      using(var process=Process.GetProcessById(pid)){
        return process.HasExited||process.StartTime.ToFileTimeUtc()!=started;
      }
    }catch(ArgumentException){return true;}
    catch(Exception error){if(!MaterialError(error))throw;return false;}
  }
  public sealed class Evidence {
    readonly uint sequence;
    readonly long owner;
    readonly byte[] marker;
    internal Evidence(uint sequence,long owner,byte[] marker){
      this.sequence=sequence;this.owner=owner;this.marker=marker;
    }
    public bool Matches(uint sequence,long owner,uint ownerPid,byte[] marker){
      if(sequence!=this.sequence||ownerPid!=0||(owner!=0&&owner!=this.owner)||marker==null||marker.Length!=this.marker.Length)return false;
      for(int i=0;i<marker.Length;i++)if(marker[i]!=this.marker[i])return false;
      return true;
    }
  }
  public static string Recover(string journal,Func<Evidence,Dictionary<string,string>,string> restore){
    string file=journal+Suffix;
    DeleteMaterial(file+".tmp");
    if(!File.Exists(file))return "absent";
    bool retain=false;
    try{
      if(!JournalName.IsMatch(Path.GetFileName(journal))||(File.GetAttributes(file)&FileAttributes.ReparsePoint)!=0)return "invalid";
      Guid id;uint sequence;byte[] cipher;
      using(var stream=new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.Read)){
        CheckPrivate(stream);
        if(stream.Length<=20||stream.Length>MaxBytes)return "invalid";
        var reader=new BinaryReader(stream);
        id=new Guid(reader.ReadBytes(16));sequence=reader.ReadUInt32();cipher=reader.ReadBytes((int)stream.Length-20);
      }
      if(id==Guid.Empty||sequence==0)return "invalid";
      byte[] bytes=ProtectedData.Unprotect(cipher,Entropy(id,sequence),DataProtectionScope.CurrentUser);
      try{
        using(var stream=new MemoryStream(bytes,false)){
          var reader=new BinaryReader(stream,Encoding.UTF8);
          string lease=reader.ReadString();
          int pid=reader.ReadInt32();long started=reader.ReadInt64();int session=reader.ReadInt32();
          long owner=reader.ReadInt64();long created=reader.ReadInt64();
          long now=DateTime.UtcNow.Ticks;
          if(created>now||created<=now-Lifetime.Ticks)return "expired";
          using(var current=Process.GetCurrentProcess()){
            if(current.SessionId!=session||pid<=0||started<=0||owner==0||lease!=Path.GetFileName(journal)||
              !BoundJournal(journal,pid,started))return "invalid";
          }
          if(!ConfirmDead(pid,started)){retain=true;return "live-or-unknown";}
          int count=reader.ReadInt32();
          if(count<0||count>Formats.Length)return "invalid";
          var formats=new Dictionary<string,string>(StringComparer.Ordinal);
          for(int i=0;i<count;i++){
            string format=reader.ReadString();
            if(Array.IndexOf(Formats,format)<0||formats.ContainsKey(format))return "invalid";
            formats.Add(format,reader.ReadString());
          }
          if(stream.Position!=stream.Length)return "invalid";
          string result=restore(new Evidence(sequence,owner,id.ToByteArray()),formats);
          retain=result=="busy";
          return result;
        }
      }finally{Array.Clear(bytes,0,bytes.Length);}
    }catch(Exception error){if(!MaterialError(error))throw;return "invalid";}
    finally{if(!retain)DeleteMaterial(file);}
  }
}
