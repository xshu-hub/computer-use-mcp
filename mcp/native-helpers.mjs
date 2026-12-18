import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { nativeCachePath } from './data-paths.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function read(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid packaged helper');
  return readFileSync(file);
}
const sourceText = file => read(file).toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');

// Standard shell names select a desktop worker. Custom executable paths
// also select the script transport, which may provide their own interop.
export const standardWindowsShell = name => /^(?:powershell|pwsh)(?:\.exe)?$/i.test(name);

function validLibrary(root, manifest, kind) {
  const entry = manifest.helpers?.[kind];
  if (entry?.file !== 'wcu-' + kind + '-netfx.dll') return false;
  // The native assembly is built from the literal C# here-string, as in
  // build-native.ps1. Ignore unrelated edits to the PowerShell functions.
  const source = kind === 'native'
    ? /^\$script:WcuCs = @'\n([\s\S]*?)\n'@$/m.exec(sourceText(path.join(root, 'windows-uia.ps1')))?.[1]
    : sourceText(path.join(root, 'windows-' + kind + '.cs'));
  return Boolean(source) && digest(source).slice(0, 16) === entry.sourceHash &&
    digest(read(path.join(root, 'native', entry.file))) === entry.sha256;
}

// Check each launch, including after an update while the caller stays open.
// A partial installation or developer edit can still use the script entry.
export function verifiedWindowsHelper(role, root = scripts) {
  const kind = role === 'desktop' ? 'control' : role;
  if (kind !== 'ipc' && kind !== 'control') return null;
  const directory = path.join(root, 'native');
  const name = 'wcu-' + kind + '-netfx.exe';
  const executable = path.join(directory, name);
  try {
    if (!lstatSync(directory).isDirectory()) return null;
    const manifest = JSON.parse(read(path.join(directory, 'manifest.json')).toString('utf8'));
    const entry = manifest[kind];
    if (manifest.schemaVersion !== 1 || manifest.runtime !== 'netfx-clr4' || entry?.file !== name) return null;
    const source = kind === 'ipc' ? 'win-ipc-bridge.ps1' : 'win-control-host.cs';
    if (digest(sourceText(path.join(root, source))) !== entry.sourceSha256 || digest(read(executable)) !== entry.sha256) return null;
    if (kind === 'control' && !validLibrary(root, manifest, 'takeover')) return null;
    if (role === 'desktop' && (!validLibrary(root, manifest, 'native') || !validLibrary(root, manifest, 'clipboard'))) return null;
    return executable;
  } catch {
    return null;
  }
}

// Windows keeps loaded EXEs and DLLs locked. npm reuses the same retirement
// directory on every install, so even a successful upgrade can block the next
// one. Run an immutable copy instead. Keep the desktop worker beside its
// matching libraries so a running host cannot mix two releases.
const controlRuntime = [
  'native/wcu-control-netfx.exe', 'native/wcu-takeover-netfx.dll',
  'native/wcu-clipboard-netfx.dll', 'native/wcu-native-netfx.dll', 'native/wcu-ocr-netfx.dll',
  'native/manifest.json', 'native-loader.ps1', 'windows-uia.ps1', 'windows-clipboard.cs', 'wcu-data-paths.ps1',
];
// Windows can supply an 8.3 profile path (e.g. RUNNER~1). Expand only
// ordinary short-name directories, never resolve a junction into a trusted
// cache path. The full path is still checked before staging and on reuse.
function expandShortDirectories(directory) {
  if (!directory.includes('~')) return directory;
  const root = path.parse(directory).root;
  let parent = root;
  for (const part of directory.slice(root.length).split(path.sep)) {
    const child = path.join(parent, part);
    if (/~\d+(?:\.[^.]+)?$/.test(part)) {
      if (!lstatSync(child).isDirectory()) throw new Error('Invalid native cache directory');
      const resolved = realpathSync.native(child);
      if (path.dirname(resolved).toLowerCase() !== parent.toLowerCase()) throw new Error('Redirected native cache directory');
      parent = resolved;
    } else {
      parent = child;
    }
  }
  return parent;
}

function validRuntime(dir, files) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
  const native = path.join(dir, 'native');
  if (!lstatSync(native).isDirectory() || realpathSync.native(native).toLowerCase() !== native.toLowerCase()) return false;
  // Reject unexpected assemblies and sidecar .config files as well as links.
  if (readdirSync(dir).length + readdirSync(native).length !== files.size + 1) return false;
  for (const [name, bytes] of files) if (!read(path.join(dir, name)).equals(bytes)) return false;
  return true;
}

export function runtimeWindowsHelper(role, env = process.env) {
  if (process.platform !== 'win32') return null;
  const exe = verifiedWindowsHelper(role);
  if (!exe) return null;
  try {
    const names = role === 'ipc' ? ['native/wcu-ipc-netfx.exe'] : controlRuntime;
    const files = new Map(names.map(name => [name, read(path.join(scripts, name))]));
    const hash = createHash('sha256');
    for (const [name, bytes] of files) hash.update(name).update(digest(bytes));
    const configured = nativeCachePath(env);
    if (!path.isAbsolute(configured)) return null;
    const cache = expandShortDirectories(configured);
    const dir = path.join(cache, 'run-' + hash.digest('hex').slice(0, 32));
    if (!lstatSync(dir, { throwIfNoEntry: false })) {
      // Reuse the compiler's NTFS, ownership and inherited ACL checks before
      // writing anything. Never use a shared temporary directory for binaries.
      const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
      execFileSync(shell, ['-NoProfile', '-NonInteractive', '-File', path.join(scripts, 'native-loader.ps1'), '-PrepareRuntimeCache'],
        { env, windowsHide: true, stdio: 'ignore', timeout: 10000 });
      if (realpathSync.native(cache).toLowerCase() !== cache.toLowerCase()) return null;
      const stage = mkdtempSync(path.join(cache, '.run-'));
      try {
        mkdirSync(path.join(stage, 'native'));
        for (const [name, bytes] of files) writeFileSync(path.join(stage, name), bytes, { flag: 'wx' });
        renameSync(stage, dir);
      } catch (error) {
        // A concurrent first launch may have published a complete copy.
        rmSync(stage, { force: true, recursive: true });
        if (!lstatSync(dir, { throwIfNoEntry: false })) throw error;
      }
    }
    return validRuntime(dir, files) ? path.join(dir, 'native', path.basename(exe)) : null;
  } catch {
    // The existing PowerShell entry point is available without a native cache.
    return null;
  }
}
