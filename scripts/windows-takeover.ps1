param(
  [string]$CancelEvent, [switch]$TestMode,
  [ValidateSet('takeover','stop','desktop')][string]$Role = 'takeover',
  [string]$ControlRoot, [string]$Fixture, [switch]$SharedLedger, [switch]$StopLatchUntilResume, [switch]$IsolatedProgress
)
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  if ($Fixture -and $env:NODE_ENV -cne 'test') {
    throw 'A native fixture requires NODE_ENV=test'
  }
  if ($IsolatedProgress -and (-not $Fixture -or $Role -ne 'takeover' -or -not $SharedLedger)) {
    throw 'The isolated progress helper requires a test fixture and shared ledger'
  }
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'windows-takeover.cs'), [Text.Encoding]::UTF8)
  $loader = Join-Path $PSScriptRoot 'native-loader.ps1'
  if ([IO.File]::Exists($loader)) { . $loader }
  $precompiled = (Get-Command Import-PackagedHelper -ErrorAction SilentlyContinue) -and (Import-PackagedHelper -Name takeover -Source $source)
  if ($precompiled) {
    # The packaged DLL was checked against this source and its SHA-256.
  } elseif ($PSVersionTable.PSEdition -eq 'Core') {
    $coreSource = "#define WCU_CORE`n" + $source
    $compile = {
      param([string]$out)
      $references = @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' | ForEach-Object { $_.FullName })
      $references += [System.Windows.Forms.Form].Assembly.Location
      $references += [System.Drawing.Graphics].Assembly.Location
      $references += [System.Reflection.Assembly]::Load('System.Windows.Forms.Primitives').Location
      $references += [System.Reflection.Assembly]::Load('Microsoft.Win32.SystemEvents').Location
      # .NET 10 splits Windows Forms / drawing contracts into these assemblies.
      $references += @(Get-ChildItem -LiteralPath $PSHOME -Filter 'System.Private.Windows*.dll' | ForEach-Object { $_.FullName })
      $options = @{TypeDefinition=$coreSource;ReferencedAssemblies=$references}
      if ($out) { $options.OutputAssembly = $out }
      Add-Type @options
    }
    if (Get-Command Import-HelperAssembly -ErrorAction SilentlyContinue) {
      $runtime = [Environment]::Version
      $file = 'wcu-takeover-core-clr{0}-{1}-{2}.dll' -f $runtime.Major,$runtime.Minor,(Get-NativeSourceHash $coreSource)
      try {
        Import-HelperAssembly -Path (Join-Path (Get-HelperCacheDir) $file) -Compile $compile
      } catch {
        # The cache only saves time. When it cannot be used (TEMP points at a
        # folder other accounts can write, the disk is full), compile in memory
        # as before rather than go without the Esc listener.
        if (-not ('WcuTakeover.Host' -as [type])) { & $compile }
      }
    } else {
      & $compile
    }
  } else {
    Add-Type -AssemblyName System.Web.Extensions
    Add-Type -TypeDefinition $source -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Core
  }
  if ($Role -ne 'takeover' -or $SharedLedger) {
    $sessionRoot = [WcuTakeover.NativeControl]::ResolveRoot($ControlRoot, $Fixture)
  }
  if ($Role -eq 'stop') {
    [WcuTakeover.NativeControl]::ObserveStop($sessionRoot, $Fixture)
  } elseif ($Role -eq 'desktop') {
    $backendScript = Join-Path $PSScriptRoot 'windows-uia.ps1'
    if ($Fixture) {
      $recover = [Action[string]] {
        param([string]$Journal)
        if ($Journal) { [IO.File]::Delete($Journal + '.fixture') }
      }
    } else {
      . $backendScript -RecoveryLibrary
      $recover = [Action[string]] {
        param([string]$Journal)
        if ($Journal) {
          [WindowsComputerUseNative]::RecoverTransaction($Journal)
          if ([IO.File]::Exists($Journal + '.clipboard') -or [IO.File]::Exists($Journal + '.clipboard.tmp')) {
            Import-ClipboardHelper
            $result = [WcuClipboardLease]::Recover($Journal)
            if ($result -in @('busy','live-or-unknown')) {
              throw [IO.IOException]::new('COMPUTER_USE_CLIPBOARD_CLEANUP_PENDING')
            }
          }
        } elseif (@([IO.Directory]::EnumerateFiles($sessionRoot, '*.clipboard*')).Count) {
          Import-ClipboardHelper
          [WcuClipboardRecovery]::Sweep($sessionRoot)
        }
      }
    }
    $executable = [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
    [WcuTakeover.NativeControl]::CoordinateDesktop($sessionRoot, $Fixture, $executable, $backendScript, $recover)
  } elseif ($Role -eq 'takeover') {
    if (-not $CancelEvent) { throw '-CancelEvent is required for takeover' }
    if ($IsolatedProgress) {
      [WcuTakeover.NativeControl]::RunOverlayFixture($Fixture)
    } elseif ($SharedLedger) {
      [WcuTakeover.Host]::Run($CancelEvent, [bool]$TestMode, $sessionRoot, [WcuTakeover.NativeControl]::StopGroup($Fixture), [bool]$StopLatchUntilResume)
    } else {
      [WcuTakeover.Host]::Run($CancelEvent, [bool]$TestMode)
    }
  } else {
    throw 'Unknown native control role'
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.ToString())
  exit 1
}
