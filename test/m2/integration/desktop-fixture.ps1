param(
  [switch]$Persistent, [switch]$Arbitrated, [switch]$StateProbe,
  [switch]$ManagedBackground, [string]$ArbitrationFixture
)
$ErrorActionPreference = 'Stop'
if (!$Persistent -or !$ArbitrationFixture -or $ArbitrationFixture -notmatch '^[a-f0-9]{32}$' -or !$env:WCU_M2_FIXTURE_DIR) { exit 91 }
$role = if ($StateProbe) { 'probe' } elseif ($Arbitrated) { 'worker' } else { exit 92 }
$log = Join-Path $env:WCU_M2_FIXTURE_DIR "$role-$PID.log"
$phaseFile = Join-Path $env:WCU_M2_FIXTURE_DIR 'phase.txt'
function Reply($value) {
  [Console]::WriteLine(($value | ConvertTo-Json -Depth 20 -Compress))
  [Console]::Out.Flush()
}
Reply @{type='ready';protocol=1;pid=$PID}
while ($null -ne ($line = [Console]::ReadLine())) {
  $request = $line | ConvertFrom-Json
  $action = [string]$request.action
  $phase = [IO.File]::ReadAllText($phaseFile)
  $result = @{id=$request.id;ok=$true;action=$action}
  if ($request.arbitration) {
    if (!$Arbitrated -or $request.arbitration -notin @('prepare','finish')) { exit 93 }
  } else {
    [IO.File]::AppendAllText($log, "$phase $action`n")
    switch ($action) {
      'input_state' {
        if (!$StateProbe) { exit 94 }
        $result.held = $phase -eq 'held'
        $result.fullscreen = $phase -eq 'fullscreen'
        $result.foreground = 1234
      }
      'health' { $result.syntheticWorker = $true }
      'list_windows' {
        $result.windows = @()
        if (!$ManagedBackground) {
          $result.windows = @(@{nativeWindowHandle=42;processId=1234;title='Synthetic window';minimized=$false})
        }
      }
      'tree' {
        $result.tree = @{id='fixture-tree';nativeWindowHandle=42;name='Synthetic window';controlType='Window';children=@()}
      }
      'test_case_application' { $result.application = 'fixture.exe' }
      'revalidate_target' { $result.valid = $true }
      'screenshot' {
        $result.screenshot = @{mimeType='image/png';width=1;height=1;path=(Join-Path $env:WCU_M2_FIXTURE_DIR 'synthetic.png')}
        if ($request.args._wcuImageData) {
          $result.screenshot.base64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($result.screenshot.path))
        }
      }
      'click' {
        if ($phase -eq 'upgrade' -and !$request.args._wcuCheckUserInput) {
          $result.ok = $false
          $result.error = 'WCU_NEEDS_INPUT: Synthetic UIA upgrade.'
        } else {
          $result.sent = $true
          $result.userInputChecked = $request.args._wcuCheckUserInput -eq $true
        }
      }
      default { exit 95 }
    }
  }
  Reply $result
}
