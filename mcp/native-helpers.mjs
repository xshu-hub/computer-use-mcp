import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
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
