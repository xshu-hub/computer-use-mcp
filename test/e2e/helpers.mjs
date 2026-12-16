import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { resolveControlTransport, sendControlCommand } from '../../mcp/control-channel.mjs';
import { resolveDataPaths } from '../../mcp/data-paths.mjs';
import { copyExtensionFixture } from '../copy-extension-fixture.mjs';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
export const BASE_TMPDIR = os.tmpdir();
export const POWERSHELL_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');

const IGNORE_FILE_LOG_FILTER = source => {
  const name = path.basename(String(source));
  return !/^FILE_(LOG|INDEX|HISTORY)\./.test(name) && !name.endsWith('.file-log.lock');
};

export function makePrivateTemp(directory) {
  if (process.platform !== 'win32') return;
  const command = String.raw`
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
foreach($owner in @($sid,[Security.Principal.SecurityIdentifier]::new('S-1-5-18'))) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
}
[IO.Directory]::SetAccessControl($env:WCU_PRIVATE_TEMP,$acl)
`;
  execFileSync(POWERSHELL_EXE, ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', command], {
    windowsHide: true,
    env: { ...process.env, WCU_PRIVATE_TEMP: directory },
  });
}

export async function withTempDir(prefix, fn, { privateTemp = false } = {}) {
  const dir = await mkdtemp(path.join(BASE_TMPDIR, prefix));
  if (privateTemp) makePrivateTemp(dir);
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
  }
}

export async function until(predicate, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    await new Promise(resolve => setTimeout(resolve, 35));
  }
}

export function parseToolJson(result) {
  assert.notEqual(result?.isError, true, `Unexpected MCP tool error: ${JSON.stringify(result)}`);
  const textPart = result?.content?.find(part => part?.type === 'text');
  assert.ok(textPart, `Expected text content in MCP result: ${JSON.stringify(result)}`);
  return JSON.parse(textPart.text);
}

export function toolErrorText(result) {
  return (result?.content ?? []).filter(p => p?.type === 'text').map(p => p.text).join('\n');
}

export function createSamplePngBuffer() {
  // Valid 1x1 RGBA PNG generated with exact CRC32 checksums.
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const sig = Buffer.from('89504e470d0a1a0a', 'hex');
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // width
  ihdr.writeUInt32BE(1, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  // Minimal zlib-compressed 1x1 scanline (filter=0, R=0, G=128, B=255, A=255)
  const idat = Buffer.from('789c6360f8cf800f0002850180', 'hex');
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

export class McpTestClient {
  constructor(command, args = [], options = {}) {
    const env = {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_HEADLESS: '1',
      WCU_INDICATOR: '0',
      ...(options.env || {}),
    };
    this.child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      ...options,
      windowsHide: true,
      env,
    });
    this.next = 1;
    this.pending = new Map();
    this.stderr = '';
    this.buffer = '';
    this.transcript = [];
    this.notifications = [];
    this.rawLines = [];
    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        this.fail(new Error(`MCP exited: ${code ?? signal}`));
        resolve({ code, signal });
      });
    });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', data => { this.stderr += data; });
    this.child.stdout.on('data', data => {
      this.buffer += data;
      let end;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        this.rawLines.push(message);
        if (message.method && !Object.hasOwn(message, 'id')) this.notifications.push(message);
        const wait = this.pending.get(message.id);
        if (wait) {
          clearTimeout(wait.timer);
          this.pending.delete(message.id);
          if (message.error) wait.reject(new Error(JSON.stringify(message.error)));
          else wait.resolve(message.result);
        }
      }
    });
    this.child.on('error', error => this.fail(error));
  }

  fail(error) {
    for (const wait of this.pending.values()) {
      clearTimeout(wait.timer);
      wait.reject(error);
    }
    this.pending.clear();
  }

  sendRaw(text) {
    this.child.stdin.write(text);
  }

  notify(method, params = {}) {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  request(method, params = {}, timeout = 30000) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${timeout}ms): ${method}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  requestWithId(id, method, params = {}, timeout = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout (${timeout}ms): ${method}#${id}`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async init(clientInfo = { name: 'wcu-e2e-client', version: '1.0.0' }) {
    const result = await this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo,
    });
    this.notify('notifications/initialized');
    return result;
  }

  async call(name, args = {}, timeout = 30000) {
    const result = await this.request('tools/call', { name, arguments: args }, timeout);
    this.transcript.push({ at: new Date().toISOString(), name, args, result });
    return result;
  }

  async close() {
    try { this.child.stdin.end(); } catch {}
    const winner = await Promise.race([
      this.exited.then(() => 'exited'),
      new Promise(resolve => setTimeout(() => resolve('timeout'), 1500)),
    ]);
    if (winner === 'timeout') {
      try { this.child.kill('SIGKILL'); } catch {}
      await Promise.race([this.exited, new Promise(resolve => setTimeout(resolve, 1000))]);
    }
  }
}

export async function createFakeUiaRoot({ slowMs = 0, customScript = null } = {}) {
  const root = await mkdtemp(path.join(BASE_TMPDIR, 'wcu-e2e-fakeuia-'));
  await copyExtensionFixture(root);
  await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true, filter: IGNORE_FILE_LOG_FILTER });
  await cp(path.join(REPO_ROOT, 'package.json'), path.join(root, 'package.json'));
  await cp(path.join(REPO_ROOT, 'docs'), path.join(root, 'docs'), { recursive: true, filter: IGNORE_FILE_LOG_FILTER }).catch(() => {});
  await mkdir(path.join(root, 'scripts'), { recursive: true });
  const logFile = path.join(root, 'requests.jsonl');
  const spawnLogFile = path.join(root, 'spawns.log');
  const pngBase64 = createSamplePngBuffer().toString('base64');

  const uiaScript = customScript ?? `param([switch]$Persistent)
[IO.File]::AppendAllText($env:WCU_FAKE_SPAWN_LOG, ("spawn:" + $PID + [char]10))
[Console]::WriteLine((@{type='ready';protocol=1;pid=$PID}|ConvertTo-Json -Compress))
while($null -ne ($line=[Console]::In.ReadLine())) {
  if ($env:WCU_FAKE_LOG) { [IO.File]::AppendAllText($env:WCU_FAKE_LOG, $line + [char]10) }
  $r = $line | ConvertFrom-Json
  if ($env:WCU_FAKE_SLOW_MS -and [int]$env:WCU_FAKE_SLOW_MS -gt 0 -and $r.action -ne 'input_state') {
    Start-Sleep -Milliseconds ([int]$env:WCU_FAKE_SLOW_MS)
  }
  if ($r.action -eq 'input_state') {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='input_state';held=($env:WCU_FAKE_HELD -eq '1');fullscreen=($env:WCU_FAKE_FULLSCREEN -eq '1');notification=5;foreground=[long]($(if($env:WCU_FAKE_FOREGROUND){$env:WCU_FAKE_FOREGROUND}else{'1'}))} | ConvertTo-Json -Compress))
    continue
  }
  if ($r.action -eq 'screenshot') {
    [Console]::WriteLine((@{id=$r.id;ok=$true;action='screenshot';screenshot=@{mimeType='image/png';base64='${pngBase64}';width=1;height=1;dpiScale=1;imageScale=1}} | ConvertTo-Json -Depth 10 -Compress))
    continue
  }
  [Console]::WriteLine((@{id=$r.id;ok=$true;action=$r.action;verification='sent';windows=@();approved=$r.args._wcuLaunchApproved} | ConvertTo-Json -Depth 20 -Compress))
}
`;
  await writeFile(path.join(root, 'scripts/windows-uia.ps1'), uiaScript, 'utf8');
  return {
    root,
    logFile,
    spawnLogFile,
    pngBase64,
    serverPath: path.join(root, 'mcp/server.mjs'),
    async readRequests() {
      const raw = await readFile(logFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    },
    async clearLog() {
      await rm(logFile, { force: true }).catch(() => {});
    },
    async spawnCount() {
      const raw = await readFile(spawnLogFile, 'utf8').catch(() => '');
      return raw.trim().split('\n').filter(Boolean).length;
    },
    async cleanup() {
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }).catch(() => {});
    },
  };
}

export async function withFakeUiaSession(optsOrEnv, fn) {
  const { slowMs = 0, env = {}, customScript = null } = optsOrEnv?.env !== undefined || optsOrEnv?.slowMs !== undefined || optsOrEnv?.customScript !== undefined
    ? optsOrEnv
    : { env: optsOrEnv ?? {} };
  const fake = await createFakeUiaRoot({ slowMs, customScript });
  const client = new McpTestClient(process.execPath, [fake.serverPath], {
    env: {
      ...process.env,
      NODE_ENV: 'test',
      WCU_TEST_NO_TAKEOVER: '1',
      WCU_BROWSER_LANE: 'off',
      WCU_INDICATOR: '0',
      WCU_DATA_DIR: fake.root,
      WCU_TEST_LEGACY_BACKEND: '1',
      WCU_FAKE_LOG: fake.logFile,
      WCU_FAKE_SPAWN_LOG: fake.spawnLogFile,
      WCU_FAKE_HELD: '0',
      WCU_FAKE_FULLSCREEN: '0',
      WCU_FAKE_FOREGROUND: '1',
      WCU_FAKE_SLOW_MS: String(slowMs || 0),
      WCU_SETTINGS_JSON: undefined,
      WCU_WORK_MODE: undefined,
      WCU_TOOL_MODE: undefined,
      WCU_ENABLED_TOOLS: undefined,
      WCU_COMPUTER_USE_ENABLED: undefined,
      WCU_BROWSER_ENABLED: undefined,
      ...env,
    },
  });
  try {
    const init = await client.init();
    return await fn({ client, fake, init });
  } finally {
    await client.close();
    await fake.cleanup();
  }
}

export async function createHttpTestServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: error.message }));
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    server,
    port: address.port,
    baseUrl,
    trustedHeaders(extra = {}) {
      return {
        host: `127.0.0.1:${address.port}`,
        origin: baseUrl,
        'x-wcu-request': '1',
        'sec-fetch-site': 'same-origin',
        connection: 'close',
        ...extra,
      };
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

export async function runPowerShell(scriptText, { env = {}, timeout = 30000 } = {}) {
  const encoded = Buffer.from(scriptText, 'utf16le').toString('base64');
  try {
    const result = await execFileAsync(
      POWERSHELL_EXE,
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      {
        windowsHide: true,
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, ...env },
      }
    );
    return { code: 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? error.message ?? '',
    };
  }
}

// ============================================================================
// Standalone General-Purpose MCP E2E Helpers
// Shared stdio and control-channel end-to-end fixture.
// ============================================================================
export {
  LIVE_DESKTOP_ENV,
  LIVE_DESKTOP_SKIP_REASON,
  isLiveDesktopEnabled,
  createFakeDesktopWorkspace,
  createStdioCluster,
  runMultiAgentWorkload,
  DesktopArbiterDouble,
  StopBusDouble,
  BrowserWorkspaceControllerDouble,
  AtomicClaimStoreDouble,
} from './concurrency-harness.mjs';

export async function createStandaloneSession({
  serverPath = path.join(REPO_ROOT, 'mcp', 'server.mjs'),
  args = [],
  env = {},
  clientInfo = { name: 'wcu-standalone-e2e', version: '1.0.0' },
  protocolVersion = '2025-06-18',
  capabilities = {},
  framing = 'ndjson',
  onServerRequest = null,
} = {}) {
  const dataRoot = await mkdtemp(path.join(BASE_TMPDIR, 'wcu-standalone-e2e-'));
  const mergedEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(k))),
    NODE_ENV: 'test',
    WCU_DATA_DIR: dataRoot,
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_HEADLESS: '1',
    WCU_TEST_NATIVE_FIXTURE: randomBytes(16).toString('hex'),
    ...env,
  };
  const { McpTestClient: SharedClient } = await import('../mcp-test-client.mjs');
  const client = new SharedClient(process.execPath, [serverPath, ...args], {
    cwd: dataRoot,
    env: mergedEnv,
    framing,
    onServerRequest,
  });
  const init = await client.init(15000, { protocolVersion, capabilities, clientInfo, framing });
  const { controlRoot } = resolveDataPaths(mergedEnv);
  let transport;
  return {
    dataRoot,
    client,
    init,
    async control(action, params = {}) {
      // This root belongs to exactly one frontend. Resolve the caller identity
      // once, while the server starts. sendControlCommand still validates the
      // live descriptor, ACL, process identity and token on every command.
      transport ??= await resolveControlTransport({ env: mergedEnv });
      try {
        const response = await until(async () => {
          try { return await sendControlCommand({ controlRoot, ...transport, action, params, env: mergedEnv }); }
          catch (error) {
            if (error.code !== 'WCU_INSTANCE_NOT_FOUND' || error.instances?.length !== 0) throw error;
            return null;
          }
        }, 30000, 'MCP control channel');
        return response.result;
      } catch (error) {
        const startupFailure = client.stderr?.match(/^Local (?:runtime|control): [^\r\n]+/m)?.[0];
        if (startupFailure) error.message += ' (' + startupFailure + ')';
        throw error;
      }
    },
    async dispose() {
      await client.closeAsync(2000);
      await rm(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    },
  };
}

export async function withStandaloneSession(options, fn) {
  const session = await createStandaloneSession(options);
  try {
    return await fn(session);
  } finally {
    await session.dispose();
  }
}

export async function assertStandaloneSessionIsolation({ browserOnly = false, lazy = false, toggleBack = false } = {}) {
  const env = { WCU_BROWSER_ENABLED: '1', WCU_BROWSER_LANE: 'on',
    ...(browserOnly ? { WCU_COMPUTER_USE_ENABLED: '0' } : {}), ...(lazy ? { WCU_TOOL_MODE: 'lazy' } : {}) };
  await withStandaloneSession({ env }, async first => {
    await withStandaloneSession({ env }, async second => {
      const state = await first.control('session.status');
      assert.equal(state.computerUse, !browserOnly);
      assert.equal(state.browser, true);
      await first.control('session.set', { computerUse: false, browser: false });
      const names = async session => (await session.client.request('tools/list')).tools.map(tool => tool.name);
      const manager = 'windows_computer_use_tools';
      if (lazy) {
        await first.client.call(manager, { operation: 'enable', names: ['*'] });
        await second.client.call(manager, { operation: 'enable', names: ['*'] });
      }
      assert.deepEqual(await names(first), [manager]);
      assert.ok((await names(second)).includes('windows_computer_use_wait'));
      const denied = await first.client.call('windows_computer_use_wait', { milliseconds: 1 });
      assert.equal(denied.isError, true);
      assert.match(toolErrorText(denied), /WCU_COMPUTER_USE_DISABLED/);
      if (toggleBack) {
        await first.control('session.set', { computerUse: true, browser: true });
        assert.equal((await first.control('session.status')).connectionId, state.connectionId);
        if (lazy) await first.client.call(manager, { operation: 'enable', names: ['*'] });
        assert.ok((await names(first)).includes('windows_computer_use_wait'));
      }
    });
  });
}

export async function withManagementUi(fn) {
  const { createManagementService, createLocalUiServer } = await import('../../mcp/cli.mjs');
  await withTempDir('wcu-e2e-management-', async root => {
    const service = createManagementService({ env: { ...process.env, WCU_DATA_DIR: root }, configFile: path.join(root, 'config.json') });
    const ui = await createLocalUiServer({ service });
    try {
      const jsonHeaders = { 'x-wcu-request': '1', 'x-wcu-session': ui.sessionToken, 'content-type': 'application/json' };
      await fn({ service, ui, jsonHeaders });
    } finally { await ui.close(); }
  });
}
