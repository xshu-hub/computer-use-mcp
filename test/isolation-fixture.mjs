import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isLockOwnerConfirmedDead } from '../mcp/policy.mjs';
import { posixProcess, probeWindowsProcess } from '../mcp/broker-client.mjs';

const PATH_KEYS = [
  ['WCU_APPROVAL_LEDGER', 'approval-ledger.json'],
  ['WCU_CONFIG_FILE', 'config.json'],
  ['WCU_USER_TABS_FILE', 'user-tabs.json'],
  ['WCU_LEARNED_INDEX_FILE', 'learned-index.json'],
  ['WCU_LAYOUT_FILE', 'overlay-layout.json'],
  ['WCU_INPUT_RECOVERY_FILE', 'input-recovery.json'],
  ['WCU_BROWSER_PROFILE', 'agent-browser'],
  ['WCU_BROWSER_DOWNLOADS', 'downloads'],
  ['WCU_TEST_CASE_DIR', 'test-cases'],
  ['WCU_EXPERIENCE_DIR', 'experience'],
  ['WCU_HOST_PORT_FILE', path.join('control', 'host-ports.json')],
  ['WCU_STATE_FILE', path.join('control', 'state.json')],
  ['WCU_ACTIVITY_FILE', path.join('control', 'activity.json')],
  ['WCU_RUN_EVENTS_FILE', path.join('control', 'run-events.jsonl')],
  ['WCU_BROWSER_EXTENSION_SECRET_FILE', path.join('control', 'extension-secret')],
  ['WCU_BROWSER_EXTENSION_STATE_FILE', path.join('control', 'extension-state.json')],
  ['WCU_BROWSER_EXTENSION_SEEN_FILE', path.join('control', 'extension-seen.json')],
];

async function walk(dir, out = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return out; throw error; }
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(file, out);
    else out.push(file);
  }
  return out;
}

function isWithin(root, file) {
  const relative = path.relative(root, file);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Keep mutable paths under taskRoot and prevent inherited WCU_* settings leaking between suites. */
export async function prepareIsolation(taskRoot, baseEnv = process.env, metadata = {}) {
  const control = path.join(taskRoot, 'control');
  await mkdir(control, { recursive: true });
  const env = { ...baseEnv, NODE_ENV: 'test', WCU_DATA_DIR: taskRoot };
  delete env.WCU_LEGACY_DATA_DIR;
  Object.assign(env, isolatedPaths(taskRoot));
  // An explicit activity file selects a read-only external feed and disables
  // normal broker publishing. The default path is already private under WCU_DATA_DIR.
  delete env.WCU_ACTIVITY_FILE;
  // This path delegates desktop creation to an external supervisor. Isolated
  // standalone tests must create and release their own hidden desktop.
  delete env.WCU_BACKGROUND_FILE;
  env.WCU_TEST_ISOLATION_ID = randomBytes(16).toString('hex');
  // Never inherit caller-owned approval credentials or host-port claims. Each
  // child creates its own runtime secret and reads ports from its private file.
  delete env.WCU_APPROVAL_SECRET;
  delete env.WCU_HOST_PORTS;
  delete env.WCU_BROWSER_EXTENSION_PIPE;
  await writeFile(env.WCU_HOST_PORT_FILE, JSON.stringify({ ports: [], pending: false }) + '\n');
  await writeFile(path.join(control, 'isolation.json'), JSON.stringify({
    schemaVersion: 1,
    isolationId: env.WCU_TEST_ISOLATION_ID,
    taskRoot,
    pid: process.pid,
    ...metadata,
  }, null, 2) + '\n');
  return env;
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; return { invalid: true, error: error.message }; }
}

async function probeDescriptor(descriptor, env) {
  if (!descriptor || !Number.isSafeInteger(descriptor.pid)) return { state: 'unknown' };
  if (process.platform === 'win32') {
    return probeWindowsProcess({ ...descriptor, env }).catch(() => ({ state: 'unknown' }));
  }
  try { return posixProcess(descriptor.pid); }
  catch { return { state: 'unknown' }; }
}

/** Diagnose leftovers and remove only locks/descriptors proven to belong to dead processes. */
export async function diagnoseIsolation(taskRoot, env = process.env, { cleanup = true } = {}) {
  const files = await walk(taskRoot);
  const diagnostics = { taskRoot, files: files.map(file => path.relative(taskRoot, file)), approvalLocks: [], brokers: [], hostPorts: null };
  const hostPortFile = env.WCU_HOST_PORT_FILE || path.join(taskRoot, 'control', 'host-ports.json');
  diagnostics.hostPorts = await readJson(hostPortFile);

  for (const file of files.filter(item => item.endsWith('.lock'))) {
    const owner = await readJson(file);
    let dead = false;
    if (owner && !owner.invalid) {
      try { dead = isLockOwnerConfirmedDead(owner); } catch { dead = false; }
    }
    const item = { file: path.relative(taskRoot, file), owner, state: dead ? 'dead' : 'present' };
    if (dead && cleanup) {
      try { await unlink(file); item.removed = true; }
      catch (error) { item.removeError = error.message; }
    }
    diagnostics.approvalLocks.push(item);
  }

  for (const file of files.filter(item => path.basename(item) === 'ready.json' && item.includes(`${path.sep}broker${path.sep}`))) {
    const descriptor = await readJson(file);
    const state = await probeDescriptor(descriptor, env);
    const item = { file: path.relative(taskRoot, file), descriptor, state: state.state };
    if (state.state === 'dead' && cleanup) {
      try { await unlink(file); item.removed = true; }
      catch (error) { item.removeError = error.message; }
    }
    diagnostics.brokers.push(item);
  }
  diagnostics.residual = diagnostics.approvalLocks.some(item => !item.removed) ||
    diagnostics.brokers.some(item => !item.removed);
  return diagnostics;
}

export function isolatedPaths(taskRoot) {
  return Object.fromEntries(PATH_KEYS.map(([key, relative]) => [key, path.join(taskRoot, relative)]));
}

export async function cleanupIsolation(taskRoot, env = process.env) {
  return diagnoseIsolation(taskRoot, env, { cleanup: true });
}

export function assertIsolatedPath(taskRoot, file) {
  if (!isWithin(taskRoot, file)) throw new Error(`Isolation path escaped task root: ${file}`);
  return file;
}
