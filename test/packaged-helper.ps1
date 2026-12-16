param([string]$Root)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot '../scripts/native-loader.ps1')
$scripts=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../scripts'))
$source=[IO.File]::ReadAllText((Join-Path $scripts 'windows-uia.ps1'),[Text.Encoding]::UTF8)
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)
$assignment=$ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$script:WcuCs'},$true)
Invoke-Expression $assignment.Extent.Text
[void][IO.Directory]::CreateDirectory((Join-Path $Root 'native'))
foreach($file in [IO.Directory]::GetFiles((Join-Path $scripts 'native'))){[IO.File]::Copy($file,(Join-Path (Join-Path $Root 'native') ([IO.Path]::GetFileName($file))),$true)}
$dll=Join-Path $Root 'native/wcu-native-netfx.dll'
$bytes=[IO.File]::ReadAllBytes($dll);$tampered=$bytes.Clone();$tampered[0]=0;[IO.File]::WriteAllBytes($dll,$tampered)
if(Import-PackagedHelper -Name native -Source $script:WcuCs -Root $Root){throw 'Tampered binary was accepted.'}
if('WindowsComputerUseNative' -as [type]){throw 'Invalid binary must not define a loaded native type.'}
[IO.File]::WriteAllBytes($dll,$bytes)
if(Import-PackagedHelper -Name native -Source ($script:WcuCs+'changed') -Root $Root){throw 'Source mismatch was accepted.'}
if(-not (Import-PackagedHelper -Name native -Source $script:WcuCs -Root $Root)){throw 'Valid packaged helper failed to load.'}
# Reading the fields does not construct a watcher or dispatch input. Check
# the packaged components against the server fallback in a fresh process.
$takeoverSource=[IO.File]::ReadAllText((Join-Path $scripts 'windows-takeover.cs'),[Text.Encoding]::UTF8)
if(-not (Import-PackagedHelper -Name takeover -Source $takeoverSource -Root $Root)){throw 'Valid takeover helper failed to load.'}
$server=[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../mcp/server.mjs'),[Text.Encoding]::UTF8)
$marker=[regex]::Match($server,'SESSION_INPUT_MARKER\s*=.*\|\|\s*0x([a-f0-9]{8})','IgnoreCase')
if(!$marker.Success){throw 'Missing server fallback input marker.'}
$expected=[Convert]::ToUInt32($marker.Groups[1].Value,16)
$watch=[WcuTakeover.NativeControl].Assembly.GetType('WcuTakeover.KeyboardWatch',$true)
$field=$watch.GetField('InputMarker',[Reflection.BindingFlags]'NonPublic, Static')
$previous=$env:WCU_INPUT_MARKER
try {
  $env:WCU_INPUT_MARKER=$null
  if([WindowsComputerUseNative]::InputMarker -ne $expected -or $field.GetValue($null) -ne $expected){
    throw 'Native input and stop-listener markers must match the server fallback.'
  }
} finally { $env:WCU_INPUT_MARKER=$previous }
@{passed=$true;markersMatch=$true;binaryTamperRejected=$true;sourceMismatchRejected=$true;validLoaded=$true}|ConvertTo-Json -Compress
