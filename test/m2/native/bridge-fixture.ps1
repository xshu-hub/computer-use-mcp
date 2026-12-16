param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
$script = Join-Path $PSScriptRoot '../../../scripts/win-ipc-bridge.ps1'
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($script, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Bridge script did not parse' }
$source = $ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.VariablePath.UserPath -eq 'source'}, $false).Right.Expression.Value
Add-Type -TypeDefinition $source
$static = [Reflection.BindingFlags]'NonPublic, Static'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$other = [Security.Principal.SecurityIdentifier]::new('S-1-5-19')
$check = [WcuBroker.Bridge].GetMethod('CheckAcl', $static)
foreach ($kind in @('file','directory')) {
  $type = if ($kind -eq 'file') { [Security.AccessControl.FileSecurity] } else { [Security.AccessControl.DirectorySecurity] }
  $acl = $type::new()
  $acl.SetOwner($administrators)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  $check.Invoke($null, @($acl, $sid, $true))
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($other, 'Read', 'Allow'))
  try { $check.Invoke($null, @($acl, $sid, $true)); throw 'Wide ACL accepted' }
  catch { if ($_.Exception.GetBaseException() -isnot [UnauthorizedAccessException]) { throw } }
}

# Drive the actual bridge request reader in one burst. Each reply must await
# a real, ACL-checked read instead of returning null on overlapping requests.
$pairingFile = Join-Path $Root 'http-pairings.json'
$acl = [Security.AccessControl.FileSecurity]::new()
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
[IO.File]::Create($pairingFile, 4096, [IO.FileOptions]::None, $acl).Dispose()
[IO.File]::WriteAllText($pairingFile, ('a' * 786432))
$identity = [WcuBroker.Bridge].GetMethod('Current', $static).Invoke($null, @())
$listenerType = [WcuBroker.Bridge].GetNestedType('Listener', [Reflection.BindingFlags]::NonPublic)
$read = $listenerType.GetMethod('ReadPairingsRequest', [Reflection.BindingFlags]'NonPublic, Instance')
$output = [IO.MemoryStream]::new()
$listener = $listenerType.GetConstructors()[0].Invoke(@($identity, 'unused', 37748736, [IO.Stream]::Null, $output, $null, $Root))
$ids = @()
for ($i=0; $i -lt 25; $i++) {
  $id = [Guid]::NewGuid().ToString('N')
  $ids += $id
  $read.Invoke($listener, @($id))
}
$deadline = [DateTime]::UtcNow.AddSeconds(2)
do {
  $lines = [Text.Encoding]::UTF8.GetString($output.ToArray()).Trim().Split([char]10)
  if ($lines.Count -ge $ids.Count) { break }
  Start-Sleep -Milliseconds 25
} while ([DateTime]::UtcNow -lt $deadline)
if ($lines.Count -ne $ids.Count) { throw 'Missing read-pairings response' }
foreach ($line in $lines) {
  $reply = $line | ConvertFrom-Json
  if ($reply.rid -notin $ids -or $reply.bytes.Length -ne 1048576) { throw 'A valid read-pairings request returned null or invalid data' }
  $ids = @($ids | Where-Object { $_ -ne $reply.rid })
}
# Match canonical Broker frames against the actual C# reader. A reused PID
# must not keep a stale control instance alive across a periodic sweep.
$probe = $listenerType.GetMethod('TryProbeControlOwner', [Reflection.BindingFlags]'NonPublic, Instance')
$namespace = [WcuBroker.Bridge].GetMethod('PidNs', $static).Invoke($null, @())
$started = [Diagnostics.Process]::GetCurrentProcess().StartTime.ToUniversalTime().ToFileTimeUtc().ToString()
$ownerChecks = 0
foreach ($sample in @(
  @{ ns = $namespace; started = $started; state = 'alive' },
  @{ ns = $namespace; started = '1'; state = 'dead' },
  @{ ns = 'win:00000000-0000-0000-0000-000000000000'; started = $started; state = 'unknown' }
)) {
  $output.SetLength(0)
  $id = [Guid]::NewGuid().ToString('N')
  $request = [ordered]@{ pid = $PID; pidNs = $sample.ns; processStarted = $sample.started; rid = $id; type = 'probe-control-owner' } | ConvertTo-Json -Compress
  if (-not $probe.Invoke($listener, @([string]$request))) { throw 'Control owner request was not recognized' }
  $response = [Text.Encoding]::UTF8.GetString($output.ToArray()) | ConvertFrom-Json
  if ($response.rid -ne $id -or $response.type -ne 'control-owner' -or $response.result.state -ne $sample.state -or
      $response.result.pidNs -ne $namespace) { throw 'Unexpected control owner reply' }
  $ownerChecks++
}
if ($probe.Invoke($listener, @(('{"channelId":"abc","type":"message","value":' + $request + '}')))) { throw 'Nested client message accepted as a private owner request' }
@{ ownerCompatible = $true; rejectsWideAcl = $true; pairingBurst = $lines.Count; ownerChecks = $ownerChecks } | ConvertTo-Json -Compress
