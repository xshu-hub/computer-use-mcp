# Keep the root choices in step with mcp/data-paths.mjs.
function Get-WcuLocalAppData {
  if ($env:LOCALAPPDATA) { return $env:LOCALAPPDATA }
  if ($env:USERPROFILE) { return (Join-Path $env:USERPROFILE 'AppData\Local') }
  return [Environment]::GetFolderPath('LocalApplicationData')
}

function Get-WcuDataPath {
  $configured = ([string]$env:WCU_DATA_DIR).Trim()
  if ($configured -and ([string][IO.Path]::GetPathRoot($configured)).Length -ge 3) {
    return [IO.Path]::GetFullPath($configured)
  }
  return (Join-Path (Get-WcuLocalAppData) 'computer-use-mcp')
}

function Resolve-WcuPhysicalPath([string]$Physical) {
  # Resolve junctions even when the MCP data directory does not yet exist.
  for ($hops = 0; $hops -lt 32; $hops++) {
    $prefix = $physical
    while ($prefix) {
      $item = Get-Item -LiteralPath $prefix -Force -ErrorAction SilentlyContinue
      if ($item -and $item.LinkType -in @('Junction','SymbolicLink')) { break }
      $prefix = [IO.Path]::GetDirectoryName($prefix)
    }
    if (-not $prefix) { return $physical }
    $target = [string](@($item.Target)[0])
    if (-not [IO.Path]::IsPathRooted($target)) { $target = Join-Path $item.Parent.FullName $target }
    if (-not [IO.Directory]::Exists($target)) { throw "MCP data junction target is unavailable: $target" }
    $tail = $physical.Substring($prefix.Length).TrimStart('\')
    $physical = if ($tail) { [IO.Path]::Combine($target,$tail) } else { $target }
  }
  throw 'Too many links in the MCP data path.'
}

function Get-WcuDataRoot { return (Resolve-WcuPhysicalPath (Get-WcuDataPath)) }

function Get-WcuNativeCachePath {
  return (Join-Path (Get-WcuLocalAppData) 'computer-use-mcp\native-cache')
}

# Only an explicitly selected data directory can be used for migration.
function Get-WcuLegacyDataPaths {
  $configured = ([string]$env:WCU_LEGACY_DATA_DIR).Trim()
  if ($configured -and ([string][IO.Path]::GetPathRoot($configured)).Length -ge 3) {
    [IO.Path]::GetFullPath($configured)
  }
}
