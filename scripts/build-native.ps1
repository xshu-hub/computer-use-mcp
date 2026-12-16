# Run with Windows PowerShell 5.1; generated artifacts are used by that runtime.
param([switch]$Check)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') { throw 'Use Windows PowerShell 5.1 to build/check .NET Framework helpers.' }
. (Join-Path $PSScriptRoot 'native-loader.ps1')
$source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-uia.ps1'), [Text.Encoding]::UTF8)
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseInput($source,[ref]$tokens,[ref]$errors)
if ($errors.Count) { throw 'Backend source did not parse.' }
foreach ($name in @('WcuCs','WcuOcrCs')) {
  $definition=$ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.VariablePath.UserPath -eq ('script:'+$name)},$true)
  $literal = $definition.Right.Expression
  if ($literal -isnot [Management.Automation.Language.StringConstantExpressionAst] -or [string]::IsNullOrWhiteSpace($literal.Value)) {
    throw "Expected literal C# source for $name"
  }
  Set-Variable -Scope Script -Name $name -Value $literal.Value
}
$sources=[ordered]@{
  native=$script:WcuCs
  ocr=$script:WcuOcrCs
  clipboard=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-clipboard.cs'),[Text.Encoding]::UTF8)
  takeover=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-takeover.cs'),[Text.Encoding]::UTF8)
}
# Keep the compiled client and the script fallback on a single C# source.
$ipcScript = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'win-ipc-bridge.ps1'), [Text.Encoding]::UTF8)
$ipcScript = $ipcScript.Replace("`r`n", "`n").Replace("`r", "`n")
$ipcSourceDigest = Get-HelperDigest ([Text.Encoding]::UTF8.GetBytes($ipcScript))
$ipcAst = [Management.Automation.Language.Parser]::ParseInput($ipcScript, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Windows IPC source did not parse.' }
$ipcSource = $ipcAst.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.VariablePath.UserPath -eq 'source'}, $false).Right.Expression
if ($ipcSource -isnot [Management.Automation.Language.StringConstantExpressionAst] -or [string]::IsNullOrWhiteSpace($ipcSource.Value)) {
  throw 'Expected literal Windows IPC bridge source.'
}
$controlCs = Join-Path $PSScriptRoot 'win-control-host.cs'
$controlSource = [IO.File]::ReadAllText($controlCs,[Text.Encoding]::UTF8).Replace("`r`n", "`n").Replace("`r", "`n")
$programs = [ordered]@{
  ipc = [ordered]@{file='wcu-ipc-netfx.exe';sourceSha256=$ipcSourceDigest}
  control = [ordered]@{file='wcu-control-netfx.exe';sourceSha256=(Get-HelperDigest ([Text.Encoding]::UTF8.GetBytes($controlSource)))}
}
$directory=Join-Path $PSScriptRoot 'native'
$manifestPath=Join-Path $directory 'manifest.json'
$pkg=[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../package.json'),[Text.Encoding]::UTF8)|ConvertFrom-Json
if ($Check) {
  $manifest=[IO.File]::ReadAllText($manifestPath,[Text.Encoding]::UTF8)|ConvertFrom-Json
  if ($manifest.version -ne $pkg.version) { throw 'Native manifest version is stale.' }
  $manifests = @($manifest.helpers.PSObject.Properties.Name)
  $dllNames = @([IO.Directory]::EnumerateFiles($directory,'*.dll') | ForEach-Object {[IO.Path]::GetFileName($_)})
  if (@(Compare-Object @($sources.Keys) $manifests).Count -or
      @(Compare-Object @($sources.Keys | ForEach-Object {"wcu-$_-netfx.dll"}) $dllNames).Count) { throw 'Unexpected native manifest entries or DLLs.' }
  foreach ($name in $sources.Keys) {
    if (-not (Import-PackagedHelper -Name $name -Source $sources[$name] -IgnoreDisable)) { throw ('Native artifact check failed: '+$name) }
  }
  foreach ($name in $programs.Keys) {
    $expected = $programs[$name]
    $programPath = Join-Path $directory $expected.file
    if ($manifest.$name.file -cne $expected.file -or $manifest.$name.sourceSha256 -cne $expected.sourceSha256 -or
        -not [IO.File]::Exists($programPath) -or ([IO.File]::GetAttributes($programPath) -band [IO.FileAttributes]::ReparsePoint) -or
        $manifest.$name.sha256 -cne (Get-HelperDigest ([IO.File]::ReadAllBytes($programPath)))) {
      throw "Windows $name executable failed integrity verification."
    }
  }
  @{passed=$true;version=$pkg.version;helpers=$sources.Keys;integrity=$true;programs=$programs.Keys}|ConvertTo-Json -Compress
  return
}
[void][IO.Directory]::CreateDirectory($directory)
$temporary=Join-Path ([IO.Path]::GetTempPath()) ('wcu-native-build-'+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($temporary)
$helpers=[ordered]@{}
try {
foreach ($name in $sources.Keys) {
  $target=Join-Path $temporary ('wcu-'+$name+'-netfx.dll')
  if ($name -eq 'ocr') {
    $systemRoot=[Environment]::GetEnvironmentVariable('SystemRoot')
    $metadata=Join-Path $systemRoot 'System32/WinMetadata'
    $framework=[Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
    $references=@('Windows.Media.winmd','Windows.Storage.winmd','Windows.Graphics.winmd','Windows.Foundation.winmd','Windows.Globalization.winmd')|ForEach-Object { '/r:'+(Join-Path $metadata $_) }
    $references+=@('System.Runtime.dll','System.dll','System.Runtime.WindowsRuntime.dll')|ForEach-Object { '/r:'+(Join-Path $framework $_) }
    $cs=Join-Path $temporary 'ocr.cs';[IO.File]::WriteAllText($cs,$sources.ocr,[Text.Encoding]::UTF8)
    $messages=& (Join-Path $framework 'csc.exe') (@('/nologo','/codepage:65001','/target:library',('/out:'+$target))+$references+@($cs)) 2>&1
    if ($LASTEXITCODE -ne 0) { throw ('OCR compilation failed: '+($messages|Out-String)) }
  } else {
    $refs=if($name -eq 'takeover'){@('System.Windows.Forms','System.Drawing','System.Web.Extensions','System.Core')}elseif($name -eq 'clipboard'){@('System.Windows.Forms','System.Drawing','System.Security')}else{@('System')}
    Add-Type -TypeDefinition $sources[$name] -ReferencedAssemblies $refs -OutputAssembly $target
  }
  $file=[IO.Path]::GetFileName($target)
  $helpers[$name]=[ordered]@{file=$file;sourceHash=(Get-NativeSourceHash $sources[$name]);sha256=(Get-HelperDigest ([IO.File]::ReadAllBytes($target)))}
}
$ipcCs = Join-Path $temporary 'ipc.cs'
[IO.File]::WriteAllText($ipcCs, $ipcSource.Value, [Text.Encoding]::UTF8)
$compiler = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
foreach ($name in $programs.Keys) {
  $target = Join-Path $temporary $programs[$name].file
  $arguments = @('/nologo', '/codepage:65001', '/target:winexe', '/optimize+', ("/out:" + $target))
  if ($name -eq 'control') {
    foreach ($dependency in @('takeover','native','clipboard')) {
      $arguments += '/r:' + (Join-Path $temporary $helpers[$dependency].file)
    }
    $arguments += $controlCs
  } else {
    $arguments += $ipcCs
  }
  $messages = & $compiler @arguments 2>&1
  if ($LASTEXITCODE -ne 0) { throw ("Windows $name compilation failed: " + ($messages | Out-String)) }
  $programs[$name].sha256 = Get-HelperDigest ([IO.File]::ReadAllBytes($target))
}
$manifest=[ordered]@{schemaVersion=1;version=$pkg.version;runtime='netfx-clr4';helpers=$helpers;ipc=$programs.ipc;control=$programs.control}
$stagedManifest=Join-Path $temporary 'manifest.json'
$json = ($manifest | ConvertTo-Json -Depth 8).Replace(([string][char]13+[char]10),[string][char]10)
[IO.File]::WriteAllText($stagedManifest,$json+[char]10,[Text.UTF8Encoding]::new($false))
foreach ($name in $sources.Keys) {
  $file=$helpers[$name].file
  [IO.File]::Copy((Join-Path $temporary $file),(Join-Path $directory $file),$true)
}
foreach ($program in $programs.Values) {
  [IO.File]::Copy((Join-Path $temporary $program.file), (Join-Path $directory $program.file), $true)
}
[IO.File]::Copy($stagedManifest,$manifestPath,$true)
@{passed=$true;version=$pkg.version;helpers=$sources.Keys;programs=$programs.Keys}|ConvertTo-Json -Compress
} finally {
  foreach ($name in $sources.Keys) { [IO.File]::Delete((Join-Path $temporary ('wcu-'+$name+'-netfx.dll'))) }
  [IO.File]::Delete((Join-Path $temporary 'manifest.json'))
  [IO.File]::Delete((Join-Path $temporary 'ocr.cs'))
  [IO.File]::Delete((Join-Path $temporary 'ipc.cs'))
  foreach ($program in $programs.Values) { [IO.File]::Delete((Join-Path $temporary $program.file)) }
  try { [IO.Directory]::Delete($temporary) } catch [IO.IOException] {}
}
