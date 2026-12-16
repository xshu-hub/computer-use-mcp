param([ValidateSet('stop-group','loader')][string]$Probe, [string]$Repository)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$scripts = Join-Path $Repository 'scripts'
if ($Probe -eq 'stop-group') {
  Add-Type -Path (Join-Path $scripts 'native/wcu-takeover-netfx.dll')
  $result = @{
    normal = [WcuTakeover.NativeControl]::LegacyStopGroup('fixture-event', $false)
    withTestMode = [WcuTakeover.NativeControl]::LegacyStopGroup('fixture-event', $true)
  }
} else {
  . (Join-Path $scripts 'windows-uia.ps1') -RecoveryLibrary
  $result = @{ loaded = [bool]('WindowsComputerUseNative' -as [type]); dataRoot = Get-WcuDataRoot; nativeCache = Get-WcuNativeCachePath }
}
$result | ConvertTo-Json -Compress
