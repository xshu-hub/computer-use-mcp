# A relocated data folder can inherit read/write access for all users of a drive.
# Verify the folder before writing executable host files or a native pipe secret.
param([Parameter(Mandatory)][string]$Root)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
trap {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
try { $userSid = $identity.User.Value }
finally { $identity.Dispose() }
$trusted = @($userSid, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0', 'S-1-3-4')
$rights = [Security.AccessControl.FileSystemRights]'ReadData,WriteData,AppendData,DeleteSubdirectoriesAndFiles,Delete,ChangePermissions,TakeOwnership'

function Get-StorageAcl($entry) {
  if ($PSVersionTable.PSEdition -eq 'Core') { return [IO.FileSystemAclExtensions]::GetAccessControl($entry) }
  return $entry.GetAccessControl()
}

# Only narrow inherited read access on the user's own default app folder.
# Root is the physical path from Node. Never edit a relocated or shared tree.
function Protect-DefaultRoot($entry, $acl) {
  if ($env:WCU_DATA_DIR -or !$env:LOCALAPPDATA -or !$entry.PSIsContainer -or
      $entry.FullName -ine [IO.Path]::Combine($env:LOCALAPPDATA, 'computer-use-mcp') -or
      ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $userSid -or
      $acl.AreAccessRulesProtected) { return }
  $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($entry.FullName))
  if ($volume.DriveType -ne 'Fixed' -or $volume.DriveFormat -ne 'NTFS') { return }

  $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
  $readOnly = [Security.AccessControl.FileSystemRights]'ReadAndExecute,Synchronize'
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  $keep = @()
  $hasOwnerAccess = $false
  $needsRepair = $false
  foreach ($rule in $rules) {
    # Leave complex, explicitly shared or writable permissions for the owner to review.
    if ($rule.AccessControlType -ne 'Allow') { return }
    if ($rule.IdentityReference.Value -notin $trusted -and ($rule.FileSystemRights -band $rights)) {
      if (!$rule.IsInherited -or ([int]$rule.FileSystemRights -band (-bnot [int]$readOnly))) { return }
      $needsRepair = $true
      continue
    }
    if ($rule.IdentityReference.Value -eq $userSid -and $rule.FileSystemRights -eq 'FullControl' -and
        $rule.InheritanceFlags -eq $inherit -and $rule.PropagationFlags -eq 'None') { $hasOwnerAccess = $true }
    if ($rule.IsInherited) { $keep += $rule }
  }
  if (!$hasOwnerAccess -or !$needsRepair) { return }
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($rule in $keep) {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
      $rule.IdentityReference, $rule.FileSystemRights, $rule.InheritanceFlags, $rule.PropagationFlags, $rule.AccessControlType))
  }
  if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::SetAccessControl($entry, $acl) }
  else { $entry.SetAccessControl($acl) }
}

$targets = @($Root, (Join-Path $Root 'browser-host'), (Join-Path $Root 'browser-host\secret'), (Join-Path $Root 'browser-extension'))
foreach ($item in $targets) {
  if (-not (Test-Path -LiteralPath $item -ErrorAction Stop)) { continue }
  $entry = Get-Item -Force -LiteralPath $item
  if ($item -eq $Root) { Protect-DefaultRoot $entry (Get-StorageAcl $entry) }
  # Always verify the on-disk ACL before the installer writes any file.
  $acl = Get-StorageAcl $entry
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'The MCP data folder must be owned by your account or local administrators.' }
  foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $rights) -and $rule.IdentityReference.Value -notin $trusted) {
      $source = if ($rule.IsInherited) { 'inherited' } else { 'explicit' }
      throw "Use a private NTFS folder for Computer Use MCP data. Check $source Allow rule on $item ($($rule.FileSystemRights)). See docs/browser-setup.md [WCU-ACL]."
    }
  }
}
