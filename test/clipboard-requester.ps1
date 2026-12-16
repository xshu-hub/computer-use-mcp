# Private fixture only: no user clipboard or visible windows.
$ErrorActionPreference='Stop'
$helper=[IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/windows-clipboard.cs'))
$probe=[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'clipboard-requester.cs'))
. (Join-Path $PSScriptRoot 'core-references.ps1')
if ($PSVersionTable.PSEdition -eq 'Core') { $helper = '#define WCU_CLIPBOARD_CORE' + [Environment]::NewLine + $helper }
Add-Type -TypeDefinition ($helper+[Environment]::NewLine+$probe) -ReferencedAssemblies (Get-HelperReferences)
try {
  [ClipboardRequesterProbe]::Run()
} catch {
  $cause = $_.Exception.InnerException
  if ($cause -is [System.ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 5 -and
      $cause.Message -in @('CreateWindowStation failed', 'SetProcessWindowStation failed')) {
    Write-Output 'SKIP private clipboard window station access denied (Win32 error 5)'
    return
  }
  throw
}
[ordered]@{passed=$true;privateWindowStation=$true;requestWindowMatches=$true;requestProcessMatches=$true;slowReadMs=150;heldOpenMs=150;confirmedRestore=$true;monitorFirstNativeEdit=$true;monitorFirstRichEdit=$true;restoreDisabled=$true;unknownConsumerKept=$true;physicalInputSent=$false}|ConvertTo-Json -Compress
