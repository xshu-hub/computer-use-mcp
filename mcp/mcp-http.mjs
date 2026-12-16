// Dual-era loopback Streamable HTTP transport, pairing ledger, request security
// boundary, control-channel integration, and revocation enforcement (M2 §5).
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { canonicalJson, isHex, isId, parseBrokerJson } from './broker-protocol.mjs';
import {
  createControlChannelServer,
  createRecentDiagnostics,
  resolveControlTransport,
} from './control-channel.mjs';
import { backendEnv, isWindowsPathString, isWsl, resolveDataPaths, windowsPath } from './data-paths.mjs';
import { makeRedactor } from './diagnostics.mjs';
import { publishFileLock, tryRecoverFileLock, windowsPidReused } from './file-lock.mjs';

export const HTTP_PAIRING_LEDGER_VERSION = 1;
export const DEFAULT_HTTP_IDLE_MS = 15 * 60 * 1000;
export const DEFAULT_REVOCATION_POLL_MS = 500;
export const MAX_PAIRING_FILE_BYTES = 1024 * 1024;
export const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;

const LOOPBACK_BIND_HOSTS = new Set(['127.0.0.1', '::1']);
const LOOPBACK_REMOTE_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PROXY_HEADERS = Object.freeze([
  'x-forwarded-for',
  'forwarded',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
]);
const LOCK_MARKER = 'wcu-http-pairings-lock-v1';
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15_000;
const MAX_LABEL_CHARS = 128;
const MAX_LOG_LINES = 200;

function httpError(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status, ...extra });
}

function sha256Hex(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function usesWindowsAcl(targetPath, env = process.env) {
  if (process.platform === 'win32') return true;
  if (!isWsl(env)) return false;
  try {
    const win = windowsPath(targetPath, { env, wsl: true });
    return isWindowsPathString(win) && /^[a-z]:[\\/]/i.test(win);
  } catch {
    return false;
  }
}

function powershellExe(env = process.env) {
  if (isWsl(env)) return env.WINDOWS_CU_POWERSHELL || 'powershell.exe';
  return env.WINDOWS_CU_POWERSHELL
    || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function toWindowsTarget(targetPath, env = process.env) {
  if (!isWsl(env)) return path.resolve(targetPath);
  const converted = windowsPath(path.resolve(targetPath), { env, wsl: true });
  if (!isWindowsPathString(converted) || !path.win32.isAbsolute(converted) || /[\r\n\0]/.test(converted)) {
    throw httpError('WCU_IPC_UNAVAILABLE', 'Invalid Windows path for private file operation.', 500);
  }
  return converted;
}

function runWindowsPowerShell(script, { env = process.env, pathVars = {}, extraVars = {}, stdinBytes = null, timeoutMs = 10_000 } = {}) {
  const projectedNames = [];
  const childEnv = { ...env, ...extraVars };
  for (const [key, value] of Object.entries(pathVars)) {
    childEnv[key] = toWindowsTarget(value, env);
    projectedNames.push(key);
  }
  const finalEnv = projectedNames.length ? backendEnv(childEnv, projectedNames) : childEnv;
  return new Promise((resolve, reject) => {
    const child = spawn(
      powershellExe(env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { env: finalEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const timer = setTimeout(() => {
      child.kill();
      reject(httpError('WCU_IPC_UNAVAILABLE', 'Windows private file helper timed out.', 500));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', chunk => {
      stdoutLen += chunk.length;
      if (stdoutLen <= 2 * 1024 * 1024) stdoutChunks.push(chunk);
      else child.kill();
    });
    child.stderr.on('data', chunk => {
      stderrLen += chunk.length;
      if (stderrLen <= 16 * 1024) stderrChunks.push(chunk);
    });
    child.stdin.on('error', () => {});
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code !== 0) {
        const err = httpError('WCU_IPC_UNAVAILABLE', stderr.trim() || `PowerShell exited with code ${code}`, 500);
        err.exitCode = code;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
    if (stdinBytes !== null) child.stdin.end(stdinBytes);
    else child.stdin.end();
  });
}

const WIN_ASSERT_PRIVATE_DIRECTORY = `
function AssertPrivateDirectory($target) {
  if (([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'REPARSE_TARGET' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $actual = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl([IO.DirectoryInfo]::new($target)) }
    else { [IO.Directory]::GetAccessControl($target) }
  $owner = $actual.GetOwner([Security.Principal.SecurityIdentifier])
  if (-not $sid.Equals($owner) -and -not $owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) { throw 'OWNER_MISMATCH' }
  if (-not $actual.AreAccessRulesProtected) { throw 'ACL_NOT_PROTECTED' }
  $rules = @($actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if ($rules.Length -ne 1 -or -not $sid.Equals($rules[0].IdentityReference) -or
      $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
      $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
      $rules[0].InheritanceFlags -ne ([Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit) -or
      $rules[0].PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None) { throw 'ACL_NOT_PRIVATE' }
}
`;

// Pure-.NET private file writer (zero Add-Type / csc.exe compilation).
// Reads raw bytes from stdin so secrets never appear in argv or env.
const WIN_WRITE_PRIVATE_SCRIPT = `
${WIN_ASSERT_PRIVATE_DIRECTORY}
$ErrorActionPreference = 'Stop'
$target = $env:WCU_PRIV_TARGET
$mode = $env:WCU_PRIV_MODE
$parent = [IO.Path]::GetDirectoryName($target)
if ([string]::IsNullOrWhiteSpace($parent)) { throw 'INVALID_PARENT' }
if (-not [IO.Directory]::Exists($parent)) {
  [void][IO.Directory]::CreateDirectory($parent)
}
if (([IO.File]::GetAttributes($parent) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw 'REPARSE_PARENT'
}
if ($env:WCU_PRIV_VERIFY_PARENT -eq '1') { AssertPrivateDirectory $parent }
if ([IO.File]::Exists($target)) {
  if (([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'REPARSE_TARGET'
  }
  if ($mode -eq 'create-new') {
    [Console]::Error.WriteLine('EEXIST')
    exit 17
  }
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
$inStream = [Console]::OpenStandardInput()
$ms = New-Object IO.MemoryStream
$inStream.CopyTo($ms)
$bytes = $ms.ToArray()
$ms.Dispose()
$tmp = [IO.Path]::Combine($parent, '.' + [IO.Path]::GetFileName($target) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
  $fs = if ($PSVersionTable.PSEdition -eq 'Core') {
    [IO.FileSystemAclExtensions]::Create([IO.FileInfo]::new($tmp), [IO.FileMode]::CreateNew,
      [Security.AccessControl.FileSystemRights]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $acl)
  } else { [IO.File]::Create($tmp, 4096, [IO.FileOptions]::None, $acl) }
  try {
    $fs.Write($bytes, 0, $bytes.Length)
    $fs.Flush($true)
  } finally {
    $fs.Dispose()
  }
  if ($mode -eq 'create-new') {
    try {
      [IO.File]::Move($tmp, $target)
    } catch [IO.IOException] {
      if ([IO.File]::Exists($target)) {
        [IO.File]::Delete($tmp)
        [Console]::Error.WriteLine('EEXIST')
        exit 17
      }
      throw
    }
  } else {
    [Console]::Out.Write($tmp)
  }
} catch {
  try { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } } catch {}
  throw
}
`;

// Pure-.NET private file reader matching scripts/win-ipc-bridge.ps1 CheckAcl/ReadPairings.
const WIN_READ_PRIVATE_SCRIPT = `
$ErrorActionPreference = 'Stop'
$target = $env:WCU_PRIV_TARGET
$limit = [int]$env:WCU_PRIV_LIMIT
$parent = [IO.Path]::GetDirectoryName($target)
if (-not [IO.File]::Exists($target)) {
  [Console]::Error.WriteLine('ENOENT')
  exit 2
}
if (([IO.File]::GetAttributes($parent) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw 'REPARSE_PARENT'
}
if (([IO.File]::GetAttributes($target) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw 'REPARSE_TARGET'
}
$token = [Security.Principal.WindowsIdentity]::GetCurrent()
try {
  $sid = $token.User
  $fs = [IO.FileStream]::new($target, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
  try {
    $acl = if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::GetAccessControl($fs) }
      else { $fs.GetAccessControl() }
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    if (-not $sid.Equals($owner)) {
      if ($null -eq $owner -or -not $owner.IsWellKnown([Security.Principal.WellKnownSidType]::BuiltinAdministratorsSid)) {
        throw 'OWNER_MISMATCH'
      }
    }
    if (-not $acl.AreAccessRulesProtected) {
      throw 'ACL_NOT_PROTECTED'
    }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow -and -not $sid.Equals($rule.IdentityReference)) {
        throw 'ACL_NOT_PRIVATE'
      }
    }
    if ($fs.Length -gt $limit) { throw 'FILE_TOO_LARGE' }
    $ms = New-Object IO.MemoryStream
    $buf = New-Object byte[] 65536
    while (($n = $fs.Read($buf, 0, $buf.Length)) -gt 0) {
      if (($ms.Length + $n) -gt $limit) { throw 'FILE_TOO_LARGE' }
      $ms.Write($buf, 0, $n)
    }
    [Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))
    $ms.Dispose()
  } finally {
    $fs.Dispose()
  }
} finally {
  $token.Dispose()
}
`;

function ensurePrivateDirectoryPosix(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw httpError('WCU_IPC_UNAVAILABLE', 'Private directory must not be a symbolic link.', 500);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw httpError('WCU_IPC_UNAVAILABLE', 'Private directory belongs to a different user.', 500);
  }
  if ((stat.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
  }
}

const WIN_PRIVATE_DIRECTORY_SCRIPT = `
${WIN_ASSERT_PRIVATE_DIRECTORY}
$ErrorActionPreference = 'Stop'
$target = $env:WCU_PRIV_TARGET
$parent = [IO.Path]::GetDirectoryName($target)
[void][IO.Directory]::CreateDirectory($parent)
if (([IO.File]::GetAttributes($parent) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'REPARSE_PARENT' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = New-Object Security.AccessControl.DirectorySecurity
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
if ($PSVersionTable.PSEdition -eq 'Core') { [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($target), $acl) }
else { [void][IO.Directory]::CreateDirectory($target, $acl) }
AssertPrivateDirectory $target
`;

export async function ensurePrivateStorageDirectory(dir, env = process.env) {
  if (usesWindowsAcl(dir, env)) {
    await runWindowsPowerShell(WIN_PRIVATE_DIRECTORY_SCRIPT, { env, pathVars: { WCU_PRIV_TARGET: dir } });
    return;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw httpError('WCU_IPC_UNAVAILABLE', 'Storage directory must be private and owned by the current user.', 500);
  }
}

export async function writePrivateFileAtomic(targetPath, bytes, { exclusive = false, env = process.env, verifyParent = false } = {}) {
  const resolved = path.resolve(targetPath);
  const parent = path.dirname(resolved);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');

  if (usesWindowsAcl(resolved, env)) {
    mkdirSync(parent, { recursive: true });
    let result;
    try {
      result = await runWindowsPowerShell(WIN_WRITE_PRIVATE_SCRIPT, {
        env,
        pathVars: { WCU_PRIV_TARGET: resolved },
        extraVars: { WCU_PRIV_MODE: exclusive ? 'create-new' : 'replace', WCU_PRIV_VERIFY_PARENT: verifyParent ? '1' : '0' },
        stdinBytes: buf,
      });
    } catch (error) {
      if (error.exitCode === 17 || /EEXIST/.test(error.stderr ?? '')) {
        throw httpError('EEXIST', `Refusing to overwrite existing file: ${resolved}`, 409);
      }
      throw error;
    }
    if (!exclusive) {
      const stagedWinPath = result.stdout.trim();
      const stagedLocalPath = isWsl(env)
        ? path.join(parent, path.win32.basename(stagedWinPath))
        : stagedWinPath;
      // A Windows reader can briefly deny replacement. Retry only the atomic
      // rename, keeping the old file intact and the staged file's protected DACL.
      for (let attempt = 0; ; attempt++) {
        try {
          renameSync(stagedLocalPath, resolved);
          break;
        } catch (error) {
          if (attempt >= 25 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) {
            try { unlinkSync(stagedLocalPath); } catch {}
            throw error;
          }
          await delay(25);
        }
      }
    }
    return;
  }

  if (verifyParent) await ensurePrivateStorageDirectory(parent, env);
  else ensurePrivateDirectoryPosix(parent);
  try {
    const existing = lstatSync(resolved);
    if (existing.isSymbolicLink()) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Refusing to write through a symbolic link.', 500);
    }
    if (exclusive) {
      throw httpError('WCU_FILE_EXISTS', `Refusing to overwrite existing file: ${resolved}`, 409);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const tmp = path.join(parent, `.${path.basename(resolved)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  let fd;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, buf);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (exclusive) {
      try {
        linkSync(tmp, resolved);
      } catch (error) {
        if (error.code === 'EEXIST') {
          throw httpError('WCU_FILE_EXISTS', `Refusing to overwrite existing file: ${resolved}`, 409);
        }
        throw error;
      } finally {
        try { unlinkSync(tmp); } catch {}
      }
    } else {
      renameSync(tmp, resolved);
    }
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function readPrivateFilePosix(targetPath, limit = MAX_PAIRING_FILE_BYTES) {
  let fd;
  try {
    const parentStat = lstatSync(path.dirname(targetPath));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Invalid parent directory.', 500);
    }
    const linkStat = lstatSync(targetPath);
    if (linkStat.isSymbolicLink()) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Pairing ledger must not be a symbolic link.', 500);
    }
    fd = openSync(targetPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Pairing ledger failed safety validation.', 500);
    }
    if (typeof process.getuid === 'function' && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Pairing ledger permissions are not private.', 500);
    }
    return readFileSync(fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

async function withPairingLock(lockFile, readyLockDir, fn) {
  await readyLockDir();
  const remove = file => {
    try { unlinkSync(file); return true; }
    catch (error) { if (error.code !== 'ENOENT') throw error; return false; }
  };
  const createOwner = marker => ({
    marker,
    pid: process.pid,
    generation: randomUUID(),
    acquiredAt: Date.now(),
    startTimeMs: Math.round(Date.now() - process.uptime() * 1000),
  });
  const parse = (raw, expected) => {
    try {
      const value = JSON.parse(raw);
      return value?.marker === expected && Number.isSafeInteger(value.pid) && value.pid > 0 &&
        typeof value.generation === 'string' && value.generation.length > 0 ? value : null;
    } catch {
      return null;
    }
  };
  const isDead = owner => {
    if (!isPidAlive(owner.pid)) return true;
    if (process.platform === 'win32' && windowsPidReused(owner)) return true;
    return Number.isFinite(owner.acquiredAt) && Date.now() - owner.acquiredAt > LOCK_STALE_MS;
  };
  const recoveryOptions = { marker: LOCK_MARKER, parse, createOwner, isDead, remove, staleMs: LOCK_STALE_MS };
  const owner = createOwner(LOCK_MARKER);
  const deadline = performance.now() + LOCK_TIMEOUT_MS;

  let acquired = false;
  while (performance.now() < deadline) {
    try {
      publishFileLock(lockFile, owner);
      acquired = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (tryRecoverFileLock(lockFile, recoveryOptions)) continue;
      await delay(15 + Math.floor(Math.random() * 25));
    }
  }
  if (!acquired) {
    throw httpError('WCU_HTTP_PAIRING_LOCK_TIMEOUT', 'Timed out waiting for http-pairings.lock.', 503);
  }
  try {
    return await fn();
  } finally {
    try {
      const current = parse(readFileSync(lockFile, 'utf8'), LOCK_MARKER);
      if (current?.generation === owner.generation) remove(lockFile);
    } catch {}
  }
}

export function validatePairingLedger(rawBytes) {
  if (!Buffer.isBuffer(rawBytes) || rawBytes.length > MAX_PAIRING_FILE_BYTES) {
    throw httpError('WCU_HTTP_PAIRING_CORRUPT', 'Pairing ledger exceeds size limit.', 500);
  }
  let parsed;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(rawBytes);
    parsed = parseBrokerJson(text);
  } catch (error) {
    throw httpError('WCU_HTTP_PAIRING_CORRUPT', `Pairing ledger is not valid JSON: ${error.message}`, 500);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      parsed.v !== HTTP_PAIRING_LEDGER_VERSION || !Array.isArray(parsed.pairings)) {
    throw httpError('WCU_HTTP_PAIRING_CORRUPT', 'Pairing ledger schema is invalid.', 500);
  }
  const seen = new Set();
  const pairings = [];
  for (const entry of parsed.pairings) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        !isId(entry.clientId) || seen.has(entry.clientId) ||
        typeof entry.label !== 'string' || !isHex(entry.tokenDigest, 64) ||
        !Number.isSafeInteger(entry.createdAt) || entry.createdAt < 0 ||
        (entry.revokedAt !== null && (!Number.isSafeInteger(entry.revokedAt) || entry.revokedAt < 0))) {
      throw httpError('WCU_HTTP_PAIRING_CORRUPT', 'Pairing ledger contains an invalid record.', 500);
    }
    seen.add(entry.clientId);
    pairings.push({
      clientId: entry.clientId,
      label: entry.label,
      tokenDigest: entry.tokenDigest,
      createdAt: entry.createdAt,
      revokedAt: entry.revokedAt,
    });
  }
  return { v: HTTP_PAIRING_LEDGER_VERSION, pairings };
}

function normalizeLabel(raw) {
  if (typeof raw !== 'string') {
    throw httpError('INVALID_ARGUMENTS', 'Pairing label (--name) must be a non-empty string.');
  }
  const label = raw.trim();
  if (!label || label.length > MAX_LABEL_CHARS || /[\r\n\0]/.test(label)) {
    throw httpError('INVALID_ARGUMENTS', `Pairing label must be 1..${MAX_LABEL_CHARS} characters without control characters.`);
  }
  return label;
}

export function createHttpPairingStore({ controlRoot, now = Date.now, env = process.env } = {}) {
  if (!controlRoot || typeof controlRoot !== 'string') {
    throw new TypeError('controlRoot is required for createHttpPairingStore');
  }
  const root = path.resolve(controlRoot);
  const filePath = path.join(root, 'http-pairings.json');
  const lockDir = path.join(root, 'http-pairing-locks');
  const lockPath = path.join(lockDir, 'http-pairings.lock');
  let lockDirReady;
  const readyLockDir = () => lockDirReady ??= ensurePrivateStorageDirectory(lockDir, env)
    .finally(() => { lockDirReady = undefined; });
  const winAcl = usesWindowsAcl(filePath, env);

  // Stat-versioned verified cache for fast Windows reads (avoids spawning
  // PowerShell per HTTP request when file inode/ctime/mtime/size is unchanged).
  let cachedVersion = null;
  let cachedLedger = null;
  let cachedExpiresMono = 0;
  let readChain = Promise.resolve();
  // Queue writers in this store before entering the bounded interprocess lock.
  // Windows ACL verification can take multiple process starts per write.
  let writeChain = Promise.resolve();
  function serializeWrite(fn) {
    const next = writeChain.then(() => withPairingLock(lockPath, readyLockDir, fn));
    writeChain = next.catch(() => {});
    return next;
  }

  function invalidateCache() {
    cachedVersion = null;
    cachedLedger = null;
    cachedExpiresMono = 0;
  }

  function statVersion(file) {
    const stat = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.size > BigInt(MAX_PAIRING_FILE_BYTES)) {
      throw httpError('WCU_IPC_UNAVAILABLE', 'Pairing ledger failed stat verification.', 500);
    }
    return [stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size, stat.nlink].join(':');
  }

  async function readLedgerRaw({ allowMissing = false, bypassCache = false } = {}) {
    if (!winAcl) {
      let raw;
      try {
        raw = readPrivateFilePosix(filePath, MAX_PAIRING_FILE_BYTES);
      } catch (error) {
        if (allowMissing && error.code === 'ENOENT') {
          return { v: HTTP_PAIRING_LEDGER_VERSION, pairings: [] };
        }
        throw error;
      }
      return validatePairingLedger(raw);
    }

    let version;
    try {
      version = statVersion(filePath);
    } catch (error) {
      invalidateCache();
      if (allowMissing && error.code === 'ENOENT') {
        return { v: HTTP_PAIRING_LEDGER_VERSION, pairings: [] };
      }
      throw error;
    }

    if (!bypassCache && cachedVersion === version && cachedLedger && performance.now() < cachedExpiresMono) {
      return cachedLedger;
    }

    // Serialize Windows ACL verification calls so concurrent reads on a freshly
    // replaced ledger never race or fail each other.
    const next = readChain.then(async () => {
      let currentVersion;
      try {
        currentVersion = statVersion(filePath);
      } catch (error) {
        invalidateCache();
        if (allowMissing && error.code === 'ENOENT') {
          return { v: HTTP_PAIRING_LEDGER_VERSION, pairings: [] };
        }
        throw error;
      }
      if (!bypassCache && cachedVersion === currentVersion && cachedLedger && performance.now() < cachedExpiresMono) {
        return cachedLedger;
      }
      let stdout;
      try {
        ({ stdout } = await runWindowsPowerShell(WIN_READ_PRIVATE_SCRIPT, {
          env,
          pathVars: { WCU_PRIV_TARGET: filePath },
          extraVars: { WCU_PRIV_LIMIT: String(MAX_PAIRING_FILE_BYTES) },
        }));
      } catch (error) {
        invalidateCache();
        if (allowMissing && (error.exitCode === 2 || /ENOENT/.test(error.stderr ?? ''))) {
          return { v: HTTP_PAIRING_LEDGER_VERSION, pairings: [] };
        }
        throw error;
      }
      const bytes = Buffer.from(stdout.trim(), 'base64');
      const ledger = validatePairingLedger(bytes);
      cachedVersion = currentVersion;
      cachedLedger = ledger;
      cachedExpiresMono = performance.now() + 1000;
      return ledger;
    });
    readChain = next.catch(() => {});
    return next;
  }

  async function writeLedger(ledger) {
    const serialized = canonicalJson(ledger) + '\n';
    await writePrivateFileAtomic(filePath, serialized, { exclusive: false, env });
    invalidateCache();
  }

  return {
    filePath,
    lockPath,

    async pair({ label, out } = {}) {
      const cleanLabel = normalizeLabel(label);
      const resolvedOut = out !== undefined && out !== null && String(out).trim() !== ''
        ? path.resolve(String(out))
        : null;
      return serializeWrite(async () => {
        const ledger = await readLedgerRaw({ allowMissing: true, bypassCache: true });
        const existingIds = new Set(ledger.pairings.map(p => p.clientId));
        let clientId;
        do {
          clientId = `client-${randomBytes(12).toString('hex')}`;
        } while (existingIds.has(clientId));
        const token = randomBytes(32).toString('base64url');
        const tokenDigest = sha256Hex(token);
        const createdAt = Math.max(0, Math.floor(now()));
        const record = {
          clientId,
          label: cleanLabel,
          tokenDigest,
          createdAt,
          revokedAt: null,
        };
        if (resolvedOut) {
          const outPayload = JSON.stringify({ clientId, label: cleanLabel, token, createdAt }, null, 2) + '\n';
          await writePrivateFileAtomic(resolvedOut, outPayload, { exclusive: true, env });
        }
        const nextLedger = {
          v: HTTP_PAIRING_LEDGER_VERSION,
          pairings: [...ledger.pairings, record],
        };
        try {
          await writeLedger(nextLedger);
        } catch (error) {
          if (resolvedOut) {
            try { unlinkSync(resolvedOut); } catch {}
          }
          throw error;
        }
        if (resolvedOut) {
          return { ok: true, clientId, label: cleanLabel, createdAt, revokedAt: null, out: resolvedOut };
        }
        return { ok: true, clientId, label: cleanLabel, token, createdAt, revokedAt: null };
      });
    },

    async list() {
      const ledger = await readLedgerRaw({ allowMissing: true, bypassCache: true });
      return {
        ok: true,
        pairings: ledger.pairings.map(({ clientId, label, createdAt, revokedAt }) => ({
          clientId,
          label,
          createdAt,
          revokedAt,
        })),
      };
    },

    async revoke({ clientId } = {}) {
      if (!isId(clientId)) {
        throw httpError('INVALID_ARGUMENTS', 'Valid clientId is required for revocation.');
      }
      return serializeWrite(async () => {
        const ledger = await readLedgerRaw({ allowMissing: true, bypassCache: true });
        const target = ledger.pairings.find(entry => entry.clientId === clientId);
        if (!target) {
          throw httpError('WCU_HTTP_PAIRING_NOT_FOUND', `HTTP pairing "${clientId}" not found.`, 404);
        }
        const revokedAt = target.revokedAt ?? Math.max(0, Math.floor(now()));
        if (target.revokedAt === null) {
          // Readers must see the committed ledger while replacement is pending or fails.
          await writeLedger({
            ...ledger,
            pairings: ledger.pairings.map(entry => entry === target ? { ...entry, revokedAt } : entry),
          });
        }
        return { clientId: target.clientId, revokedAt };
      });
    },

    async authenticate(bearer) {
      if (typeof bearer !== 'string' || !bearer || /[\s\0]/.test(bearer)) return null;
      let ledger;
      try {
        ledger = await readLedgerRaw({ allowMissing: false, bypassCache: false });
      } catch {
        // Fail closed on missing, corrupt, unreadable, symlinked, or wide-ACL ledger.
        return null;
      }
      const offeredDigest = sha256Hex(bearer);
      let matched = null;
      for (const entry of ledger.pairings) {
        const eq = constantTimeEqual(offeredDigest, entry.tokenDigest);
        if (eq && entry.revokedAt === null) matched = entry;
      }
      return matched ? { clientId: matched.clientId } : null;
    },

    async isClientActive(clientId) {
      if (!isId(clientId)) return false;
      let ledger;
      try {
        ledger = await readLedgerRaw({ allowMissing: false, bypassCache: false });
      } catch {
        return false;
      }
      return ledger.pairings.some(entry => entry.clientId === clientId && entry.revokedAt === null);
    },
  };
}

// ============================================================================
// HTTP Security Boundary Helpers (Host / Origin / Sec-Fetch-Site / Bearer)
// ============================================================================

export function formatHostAuthority(host, port) {
  const hostLiteral = host === '::1' ? '[::1]' : host;
  return `${hostLiteral}:${port}`;
}

export function isLoopbackRemoteAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string' || !remoteAddress) return false;
  return LOOPBACK_REMOTE_ADDRS.has(remoteAddress);
}

function rawHeaderValues(req, targetLower) {
  const values = [];
  const raw = req?.rawHeaders;
  if (Array.isArray(raw)) {
    for (let i = 0; i < raw.length; i += 2) {
      if (String(raw[i]).toLowerCase() === targetLower) values.push(String(raw[i + 1]));
    }
    return values;
  }
  const value = req?.headers?.[targetLower];
  if (value === undefined) return [];
  return Array.isArray(value) ? value.map(String) : [String(value)];
}

export function validateMcpHttpBoundary(req, { expectedHost, expectedPort }) {
  if (!isLoopbackRemoteAddress(req?.socket?.remoteAddress)) {
    return { ok: false, reason: 'Non-loopback client address is forbidden.' };
  }
  const headers = req?.headers ?? {};
  for (const proxyHeader of PROXY_HEADERS) {
    if (headers[proxyHeader] !== undefined) {
      return { ok: false, reason: `Proxy header ${proxyHeader} is forbidden.` };
    }
  }
  const hostHeaders = rawHeaderValues(req, 'host');
  if (hostHeaders.length !== 1) {
    return { ok: false, reason: 'Missing or duplicate Host header.' };
  }
  const expectedAuthority = formatHostAuthority(expectedHost, expectedPort).toLowerCase();
  const actualHost = hostHeaders[0].trim().toLowerCase();
  const defaultPortMatch = expectedPort === 80 && actualHost === (expectedHost === '::1' ? '[::1]' : expectedHost);
  if (actualHost !== expectedAuthority && !defaultPortMatch) {
    return { ok: false, reason: `Host header must match bound loopback endpoint (${expectedAuthority}).` };
  }
  const secFetchSite = headers['sec-fetch-site'];
  if (secFetchSite !== undefined) {
    const val = String(secFetchSite).trim().toLowerCase();
    if (val !== 'same-origin' && val !== 'none') {
      return { ok: false, reason: `Cross-site Sec-Fetch-Site (${val}) is forbidden.` };
    }
  }
  const originHeaders = rawHeaderValues(req, 'origin');
  if (originHeaders.length > 1) {
    return { ok: false, reason: 'Duplicate Origin header is forbidden.' };
  }
  if (originHeaders.length === 1) {
    const rawOrigin = originHeaders[0].trim();
    if (!rawOrigin || rawOrigin.toLowerCase() === 'null') {
      return { ok: false, reason: 'Invalid Origin header.' };
    }
    let parsed;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      return { ok: false, reason: 'Malformed Origin header.' };
    }
    const parsedHost = parsed.port ? parsed.host.toLowerCase() : `${parsed.hostname.toLowerCase()}:${parsed.protocol === 'https:' ? 443 : 80}`;
    if (parsed.protocol !== 'http:' || parsedHost !== expectedAuthority) {
      return { ok: false, reason: 'Origin header does not match bound loopback endpoint.' };
    }
  }
  return { ok: true };
}

export function extractBearerToken(req) {
  const authHeaders = rawHeaderValues(req, 'authorization');
  if (authHeaders.length !== 1) return null;
  const match = /^Bearer[ \t]+([A-Za-z0-9._~+\/-]+=*)$/.exec(authHeaders[0].trim());
  return match ? match[1] : null;
}

export function sendHttpJsonError(res, status, code, message, { headers = {}, id = null, data } = {}) {
  const error = { code, message, ...(data !== undefined ? { data } : {}) };
  const body = JSON.stringify({ jsonrpc: '2.0', id, error });
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...headers,
  });
  res.end(body);
}

export async function readHttpBody(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  const declared = req.headers['content-length'];
  if (declared !== undefined) {
    const length = Number(declared);
    if (!Number.isSafeInteger(length) || length < 0) {
      throw httpError('INVALID_BODY', 'Invalid Content-Length header.', 400);
    }
    if (length > maxBytes) {
      throw httpError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`, 413);
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw httpError('PAYLOAD_TOO_LARGE', `Request body exceeds ${maxBytes} bytes.`, 413);
    }
    chunks.push(buf);
  }
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
}

// ============================================================================
// Dual-Era Loopback Streamable HTTP Server (Contract §1 & §5)
// ============================================================================

export async function serveHttp({
  startup,
  host = '127.0.0.1',
  port = 0,
  protocol = 'legacy',
  appFactory,
  managementService,
  hostPorts,
  signal,
  env = process.env,
  getConfigNotices = () => startup?.configNotices ?? [],
  // Optional overrides for deterministic offline tests
  now = Date.now,
  idleTimeoutMs = DEFAULT_HTTP_IDLE_MS,
  replayTtlMs,
  maxReplayEvents,
  revocationPollMs = DEFAULT_REVOCATION_POLL_MS,
  keepAliveMs,
  controlTransport,
  loadModernSdk,
} = {}) {
  const normalizedHost = String(host ?? '127.0.0.1').trim();
  if (!LOOPBACK_BIND_HOSTS.has(normalizedHost)) {
    throw httpError('WCU_NON_LOOPBACK_FORBIDDEN', `MCP HTTP host must be 127.0.0.1 or ::1, got: ${host}`, 400);
  }
  const numericPort = Number(port ?? 0);
  if (!Number.isSafeInteger(numericPort) || numericPort < 0 || numericPort > 65535) {
    throw httpError('INVALID_ARGUMENTS', `MCP HTTP port must be an integer in 0..65535, got: ${port}`, 400);
  }
  const normalizedProtocol = String(protocol ?? 'legacy').trim().toLowerCase();
  if (normalizedProtocol !== 'legacy' && normalizedProtocol !== 'modern') {
    throw httpError('INVALID_ARGUMENTS', `MCP HTTP protocol must be legacy or modern, got: ${protocol}`, 400);
  }
  if (typeof appFactory !== 'function') {
    throw new TypeError('serveHttp requires appFactory: () => Promise<Application>');
  }
  if (signal?.aborted) {
    throw signal.reason ?? httpError('COMPUTER_USE_CANCELLED', 'HTTP server start aborted.', 499);
  }

  const paths = startup?.paths ?? resolveDataPaths(env);
  const controlRoot = managementService?.controlRoot ?? paths.controlRoot;
  const pairingStore = createHttpPairingStore({ controlRoot, now, env });
  const recentDiagnostics = createRecentDiagnostics();
  const redact = makeRedactor({ secrets: [env.WCU_APPROVAL_SECRET].filter(Boolean) });
  const logs = [];
  const logLine = line => {
    logs.push({ loggedAt: Math.max(0, Math.floor(now())), line: redact(String(line)).slice(0, 600) });
    if (logs.length > MAX_LOG_LINES) logs.shift();
  };

  let app;
  let adapter;
  let server;
  let controlChannel;
  let boundPort = null;
  let registeredPort = false;
  let accepting = false;
  let revocationTimer;
  let closing;
  let deferredControlClose;

  const stopAcceptingAndClose = async ({ deferControlClose = false } = {}) => {
    accepting = false;
    if (revocationTimer) {
      clearInterval(revocationTimer);
      revocationTimer = undefined;
    }
    if (signal) signal.removeEventListener('abort', onAbortSignal);
    const errors = [];
    try { await adapter?.close(); } catch (error) { errors.push(error); }
    try { await app?.close(); } catch (error) { errors.push(error); }
    if (server) {
      try {
        server.closeAllConnections?.();
        await new Promise(resolve => server.close(() => resolve()));
      } catch (error) { errors.push(error); }
    }
    if (registeredPort && boundPort !== null) {
      try { hostPorts?.unregisterPort(boundPort); } catch (error) { errors.push(error); }
      registeredPort = false;
    }
    try { hostPorts?.setPending(false); } catch (error) { errors.push(error); }
    if (controlChannel) {
      const ch = controlChannel;
      controlChannel = undefined;
      if (deferControlClose) {
        deferredControlClose = new Promise(resolve => {
          setTimeout(() => {
            void ch.close().catch(() => {}).finally(resolve);
          }, 25);
        });
      } else {
        try { await ch.close(); } catch (error) { errors.push(error); }
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'HTTP listener did not close cleanly');
  };

  const close = async () => {
    if (!closing) closing = stopAcceptingAndClose({ deferControlClose: false });
    try {
      await closing;
    } finally {
      if (deferredControlClose) await deferredControlClose;
    }
  };
  const onAbortSignal = () => { void close().catch(() => {}); };

  try {
    // Load the chosen era adapter before opening a listening socket (fails fast
    // if --protocol=modern is requested without optional @modelcontextprotocol/server).
    const adapterOptions = {
      getConfigNotices,
      recordCall: recentDiagnostics.recordCall,
      logLine,
      now,
      idleTimeoutMs,
      ...(replayTtlMs !== undefined ? { replayTtlMs } : {}),
      ...(maxReplayEvents !== undefined ? { maxReplayEvents } : {}),
      ...(keepAliveMs !== undefined ? { keepAliveMs } : {}),
      ...(loadModernSdk !== undefined ? { load: loadModernSdk } : {}),
    };

    app = await appFactory();
    if (normalizedProtocol === 'legacy') {
      const { createLegacyHttpAdapter } = await import('./mcp-http-legacy.mjs');
      adapter = createLegacyHttpAdapter(app, adapterOptions);
    } else {
      const { createModernHttpAdapter } = await import('./mcp-http-modern.mjs');
      adapter = await createModernHttpAdapter(app, adapterOptions);
    }

    hostPorts?.setPending(true);

    server = createServer(async (req, res) => {
      try {
        if (!accepting) {
          sendHttpJsonError(res, 503, -32000, 'Server is shutting down or not ready.');
          return;
        }
        const boundary = validateMcpHttpBoundary(req, { expectedHost: normalizedHost, expectedPort: boundPort });
        if (!boundary.ok) {
          sendHttpJsonError(res, 403, -32000, boundary.reason);
          return;
        }
        let parsedUrl;
        try {
          parsedUrl = new URL(req.url || '/', `http://${formatHostAuthority(normalizedHost, boundPort)}`);
        } catch {
          sendHttpJsonError(res, 400, -32600, 'Invalid request URL.');
          return;
        }
        if (parsedUrl.pathname !== '/mcp') {
          sendHttpJsonError(res, 404, -32000, 'Not found.');
          return;
        }
        const bearer = extractBearerToken(req);
        const auth = bearer ? await pairingStore.authenticate(bearer) : null;
        if (!auth) {
          sendHttpJsonError(res, 401, -32000, 'Unauthorized: valid Authorization: Bearer token required.', {
            headers: { 'www-authenticate': 'Bearer' },
          });
          return;
        }
        await adapter.handleRequest(req, res, {
          clientId: auth.clientId,
          principal: `http-client:${auth.clientId}`,
          url: parsedUrl,
          baseUrl: `http://${formatHostAuthority(normalizedHost, boundPort)}`,
        });
      } catch (error) {
        logLine(`HTTP request error: ${error?.message ?? error}`);
        if (!res.headersSent) {
          const status = Number.isInteger(error?.status) ? error.status : 500;
          const rpcCode = Number.isInteger(error?.rpcCode) ? error.rpcCode : -32603;
          sendHttpJsonError(res, status, rpcCode, status < 500 ? String(error.message) : 'Internal server error.');
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    server.listen(numericPort, normalizedHost);
    await once(server, 'listening');
    const address = server.address();
    boundPort = typeof address === 'object' && address ? address.port : numericPort;
    hostPorts?.registerPort(boundPort, 'mcp-http');
    registeredPort = true;

    const resolvedTransport = controlTransport ?? await resolveControlTransport({
      env,
      powershell: startup?.powershell || undefined,
    }).catch(() => ({}));
    const instanceId = `wcu-http-${process.pid}-${randomBytes(4).toString('hex')}`;
    const version = managementService?.version ?? '0.1.0';
    controlChannel = await createControlChannelServer({
      controlRoot,
      instanceId,
      version,
      workMode: startup?.workMode ?? 'quiet',
      getConfig: () => startup?.config,
      env,
      ...resolvedTransport,
      onApprove: params => {
        if (!app.approve) throw httpError('WCU_CONTROL_SESSION_NOT_FOUND', 'No HTTP approval session is available.', 404);
        return app.approve(params);
      },
      async onHttpRevoke({ clientId }) {
        const closedSessions = await adapter.revokeClient(clientId);
        await app.revokePrincipal?.(`http-client:${clientId}`);
        logLine(`http.revoke clientId=${clientId} closedSessions=${closedSessions}`);
        return { closedSessions };
      },
      async onHttpStop() {
        logLine(`http.stop requested for ${instanceId}`);
        if (!closing) closing = stopAcceptingAndClose({ deferControlClose: true });
        await closing;
        return { stopped: true, instanceId };
      },
      onDiagnosticsRecent() {
        const recent = recentDiagnostics.recent();
        return {
          calls: recent.calls,
          logs: logs.map(entry => ({ ...entry })),
        };
      },
      onHealth() {
        return {
          instanceId,
          kind: 'http',
          protocol: normalizedProtocol,
          host: normalizedHost,
          port: boundPort,
          version,
          workMode: startup?.workMode ?? 'quiet',
          activeClients: adapter.activeClientIds().length,
          configNotices: getConfigNotices(),
        };
      },
    });

    // Fallback ledger re-check (<= 1s) closes surviving sessions/streams if a
    // control-channel revocation notification was lost or the ledger was altered.
    let polling = false;
    const pollInterval = Math.max(50, Math.min(1000, Number(revocationPollMs) || DEFAULT_REVOCATION_POLL_MS));
    revocationTimer = setInterval(() => {
      if (polling || !accepting) return;
      const activeIds = adapter.activeClientIds();
      if (!activeIds.length) return;
      polling = true;
      void (async () => {
        for (const clientId of activeIds) {
          const active = await pairingStore.isClientActive(clientId);
          if (!active) {
            const closedSessions = await adapter.revokeClient(clientId);
            await app.revokePrincipal?.(`http-client:${clientId}`);
            if (closedSessions > 0) {
              logLine(`revocation-fallback closedSessions=${closedSessions} clientId=${clientId}`);
            }
          }
        }
      })().catch(error => {
        logLine(`revocation-poll error: ${error?.message ?? error}`);
      }).finally(() => {
        polling = false;
      });
    }, pollInterval);
    revocationTimer.unref?.();

    if (signal) {
      if (signal.aborted) {
        await close();
        throw signal.reason ?? httpError('COMPUTER_USE_CANCELLED', 'HTTP server aborted during startup.', 499);
      }
      signal.addEventListener('abort', onAbortSignal, { once: true });
    }

    hostPorts?.setPending(false);
    accepting = true;
    const url = `http://${formatHostAuthority(normalizedHost, boundPort)}/mcp`;
    logLine(`MCP HTTP (${normalizedProtocol}) listening at ${url}`);

    return {
      url,
      host: normalizedHost,
      port: boundPort,
      protocol: normalizedProtocol,
      instanceId: controlChannel.instanceId,
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
