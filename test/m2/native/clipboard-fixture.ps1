param([Parameter(Mandatory)][string]$Mode, [Parameter(Mandatory)][string]$Root,
  [string]$Journal, [uint32]$Sequence = 73, [long]$OwnerWindow, [uint32]$OwnerProcess,
  [string]$Marker)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$scripts = Join-Path $PSScriptRoot '../../../scripts'
. (Join-Path $scripts 'native-loader.ps1')

if ($Mode -eq 'Cache') {
  $directory = Get-HelperCacheDir
  $cache = Join-Path $directory 'wcu-native-fixture.dll'
  Import-HelperAssembly -Path $cache -Compile {
    param($Output)
    [IO.File]::AppendAllText((Join-Path $Root 'compile.log'), "$PID`n")
    Add-Type -TypeDefinition 'public static class WcuCacheFixture { public static int Value() { return 42; } }' -OutputAssembly $Output
  }
  Write-Output ([WcuCacheFixture]::Value())
  return
}

Add-Type -AssemblyName System.Windows.Forms, System.Security
$dll = Join-Path $scripts 'native/wcu-clipboard-netfx.dll'
[void][Reflection.Assembly]::LoadFrom([IO.Path]::GetFullPath($dll))
if ($Mode -eq 'Write') {
  $proc = [Diagnostics.Process]::GetCurrentProcess()
  $Journal = Join-Path $Root ("{0}-{1}-1.json" -f $PID, $proc.StartTime.ToFileTimeUtc())
  $formats = [Collections.Generic.Dictionary[string,string]]::new()
  $formats.Add([Windows.Forms.DataFormats]::UnicodeText, 'original clipboard fixture')
  $formats.Add([Windows.Forms.DataFormats]::Rtf, '{\rtf1 old format}')
  $formats.Add('UnapprovedCustomFormat', 'fake payload to paste')
  $lease = [WcuClipboardRecovery]::new($Journal, 4097, $formats)
  $lease.Commit($Sequence)
  try {
    [Console]::WriteLine((@{ journal = $Journal; marker = [Convert]::ToBase64String($lease.Marker); pid = $PID } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
    [Console]::ReadLine() | Out-Null
  } finally {
    $lease.Remove()
    [IO.File]::WriteAllText((Join-Path $Root 'finally.txt'), 'executed')
  }
  return
}
if ($Mode -eq 'Sweep') { [WcuClipboardRecovery]::Sweep($Root); return }
if ($Mode -eq 'Expire') {
  $file = $Journal + '.clipboard'
  $bytes = [IO.File]::ReadAllBytes($file)
  $id = [Guid]::new([byte[]]$bytes[0..15]).ToString('N')
  $seq = [BitConverter]::ToUInt32($bytes, 16)
  $entropy = [Text.Encoding]::ASCII.GetBytes("wcu-clipboard-recovery-v1:${id}:$seq")
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  $plain = [Security.Cryptography.ProtectedData]::Unprotect([byte[]]$bytes[20..($bytes.Length-1)], $entropy, $scope)
  $stream = [IO.MemoryStream]::new($plain)
  $reader = [IO.BinaryReader]::new($stream)
  $null = $reader.ReadString()
  $stream.Position += 24
  [IO.BinaryWriter]::new($stream).Write([DateTime]::UtcNow.AddMinutes(-6).Ticks)
  $cipher = [Security.Cryptography.ProtectedData]::Protect($plain, $entropy, $scope)
  [IO.File]::WriteAllBytes($file, [byte[]]($bytes[0..19] + $cipher))
  return
}
if ($Mode -ne 'Recover') { throw 'Unknown fixture mode' }

# This exercises the same decrypted evidence check through an in-memory
# clipboard. It does not call WcuClipboardLease.Recover or any user32 API.
$written = [Collections.Generic.Dictionary[string,string]]::new()
$nonce = if ($Marker) { [Convert]::FromBase64String($Marker) } else { $null }
$write = [Func[WcuClipboardRecovery+Evidence,Collections.Generic.Dictionary[string,string],string]] {
  param($Evidence, $Formats)
  if (-not $Evidence.Matches($Sequence, $OwnerWindow, $OwnerProcess, $nonce)) { return 'unowned' }
  foreach ($format in $Formats.Keys) { $written.Add($format, $Formats[$format]) }
  return 'restored'
}
$result = [WcuClipboardRecovery]::Recover($Journal, $write)
@{ result = $result; formats = $written } | ConvertTo-Json -Depth 4 -Compress
