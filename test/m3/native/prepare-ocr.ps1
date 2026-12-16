param([string]$Source, [string]$Destination, [switch]$UseInstalledEngine)
$ErrorActionPreference = 'Stop'
$sourceText = [IO.File]::ReadAllText($Source)
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseInput($sourceText, [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Cannot parse backend source' }

# Retain the real PS7 launcher, line protocol, OCR decoder and process cleanup.
# Replace desktop initialization and screenshot acquisition. The offline test
# also replaces WinRT recognition. The installed-language probe keeps it.
$bodies = @{
  'Load-Assemblies' = @'
{
  param([switch]$NativeOnly)
  if (-not ('WindowsComputerUseNative' -as [type])) {
    if (-not (Import-PackagedHelper -Name native -Source $script:WcuCs)) { throw 'Missing fixture native DLL' }
  }
}
'@
  'Invoke-Action' = @'
{
  param([string]$Action, [object]$InputObject)
  if ($Action -ne 'ocr') { throw 'Only fixture OCR is allowed' }
  if (-not $script:FixtureCancel) {
    $env:WCU_CANCEL_EVENT = 'Local\WCU-OCR-' + [Guid]::NewGuid().ToString('N')
    $script:FixtureCancel = [Threading.EventWaitHandle]::new($false, [Threading.EventResetMode]::ManualReset, $env:WCU_CANCEL_EVENT)
  }
  [void]$script:FixtureCancel.Reset()
  $arguments = @{ Language = [string]$InputObject.language }
  if ($InputObject.pngPath) { $arguments.PngPath = [string]$InputObject.pngPath }
  else { $arguments.PngBytes = [Convert]::FromBase64String($InputObject.png) }
  $ocr = Invoke-Ocr @arguments
  return @{ ok = $true; ocr = $ocr; readerPid = $script:OcrProcess.Id; edition = $PSVersionTable.PSEdition }
}
'@
  'Get-OcrHelper' = @'
{
  if ($PSVersionTable.PSEdition -ne 'Desktop' -or $PSVersionTable.PSVersion -lt [version]'5.1') {
    throw 'Expected Windows PowerShell 5.1 in the reader'
  }
  Add-Type -Path (Join-Path $PSScriptRoot 'fake-ocr.cs')
}
'@
}

if ($UseInstalledEngine) { $bodies.Remove('Get-OcrHelper') }

$functions = $ast.FindAll({
  param($node)
  $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $bodies.ContainsKey($node.Name)
}, $true)
if ($functions.Count -ne $bodies.Count) { throw 'OCR fixture boundaries changed' }
foreach ($function in ($functions | Sort-Object { $_.Body.Extent.StartOffset } -Descending)) {
  $start = $function.Body.Extent.StartOffset
  $end = $function.Body.Extent.EndOffset
  $sourceText = $sourceText.Substring(0, $start) + $bodies[$function.Name] + $sourceText.Substring($end)
}
[IO.File]::WriteAllText($Destination, $sourceText, [Text.UTF8Encoding]::new($true))
