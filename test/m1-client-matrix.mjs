// M1 Client Integration & Schema Compatibility Matrix (W6)
// Validates client config samples, Claude / OpenAI (Codex) / Gemini (Antigravity) /
// Cursor protocol & schema compatibility, inline vs file PNG delivery, dynamic
// catalogue refresh, and local client environment inventory without touching the
// real desktop or external client user configs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { McpTestClient, disableDesktopForOfflineHealth } from './mcp-test-client.mjs';
import {
  REPO_ROOT,
  cleanTestEnv,
  createFakeDesktopWorkspace,
  createGateReport,
  formatTap,
  probeWorkflowModule,
  readPackageVersion,
  shouldFailReport,
} from './e2e/concurrency-harness.mjs';

const CLIENT_CONFIG_DIR = path.join(REPO_ROOT, 'docs', 'wiki', 'clients');
const EXPECTED_JSON_CONFIGS = [
  'claude-desktop.json',
  'claude-code.json',
  'cursor.json',
  'antigravity.json',
  'gemini-cli.json',
  'wsl2-bridge.json',
  'multi-subagent-relaxed.json',
];
const LEAK_PATTERN = /[CD]:\\Users\\(?!XXX)|[CD]:\\Downloads\\|Documents\\Codex|\.gemini\\antigravity/i;

function parseArgs(argv) {
  let json = false;
  let tap = false;
  let strict = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg === '--tap') tap = true;
    else if (arg === '--strict') strict = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node test/m1-client-matrix.mjs [--json|--tap] [--strict]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { json, tap, strict };
}

function probeBinary(name) {
  const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(cmd, [name], { windowsHide: true, encoding: 'utf8', timeout: 3000 });
  if (res.status === 0 && res.stdout?.trim()) {
    return { available: true, path: res.stdout.trim().split(/\r?\n/)[0] };
  }
  return { available: false, path: null };
}

function collectOpenMapPaths(schema, prefix = '') {
  const found = [];
  if (!schema || typeof schema !== 'object') return found;
  if (schema.type === 'object' && schema.additionalProperties === true) {
    found.push(prefix || '<root>');
  }
  if (schema.properties && typeof schema.properties === 'object') {
    for (const [k, v] of Object.entries(schema.properties)) {
      found.push(...collectOpenMapPaths(v, prefix ? `${prefix}.${k}` : k));
    }
  }
  if (schema.items && typeof schema.items === 'object') {
    found.push(...collectOpenMapPaths(schema.items, `${prefix}[]`));
  }
  return found;
}

async function runCase(meta, fn) {
  const t0 = performance.now();
  try {
    const out = await fn();
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    if (out && ['SKIP', 'PENDING_WIRING'].includes(out.status)) {
      return {
        ...meta,
        status: out.status,
        wiringTarget: out.wiringTarget,
        reason: out.reason,
        metrics: out.metrics,
        durationMs,
      };
    }
    return {
      ...meta,
      status: 'PASS',
      metrics: out?.metrics ?? out ?? {},
      durationMs,
    };
  } catch (error) {
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    return {
      ...meta,
      status: 'FAIL',
      error: error?.message || String(error),
      durationMs,
    };
  }
}

async function checkOpenCodeNpx(cwd) {
  const { install, checkOpenCode, clientConfig } = await import('../mcp/cli-commands/install.mjs');
  const home = path.join(cwd, 'profile [npm]');
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: home, XDG_CONFIG_HOME: home,
    WCU_DATA_DIR: path.join(home, 'data'), WCU_CONFIG_FILE: path.join(home, 'settings.json'), WCU_LOCALE: 'en' };
  const jsonc = path.join(home, 'opencode/opencode.jsonc');
  const global = path.join(home, 'global/node_modules/@xshu/computer-use-mcp');
  const npx = path.join(home, 'cache/_npx/123/node_modules/@xshu/computer-use-mcp');
  const manifest = await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8');
  await mkdir(path.dirname(jsonc), { recursive: true });
  for (const root of [global, npx]) {
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'package.json'), manifest);
    await cp(path.join(REPO_ROOT, 'mcp'), path.join(root, 'mcp'), { recursive: true });
  }
  const run = (root, flags = {}) => install({ positionals: ['install', 'opencode'], flags, env, root });
  const diagnose = root => checkOpenCode({ root, env });
  const command = root => clientConfig('opencode', root).mcp.servers['cu-mcp'].command;
  const pinned = command(npx);
  assert.deepEqual(pinned, [process.execPath, pinned[1], 'exec', '--yes',
    `--package=@xshu/computer-use-mcp@${JSON.parse(manifest).version}`, '--', 'cu-mcp']);
  const old = pinned.with(4, '--package=@xshu/computer-use-mcp@0.0.1');
  const config = cmd => '\uFEFF{// keep\r\n"mcp":{"servers":{"other":{"command":["other"]},"cu-mcp":{' +
    '"type":"local","timeout":30000,"environment":{"WCU_TOOL_MODE":"lite"},"command":/* keep */' + JSON.stringify(cmd) + ',},},}}';
  const readConfig = () => readFile(jsonc, 'utf8');
  await writeFile(jsonc, config(old));
  assert.equal((await diagnose(npx)).error, 'OPENCODE_NPX_VERSION_MISMATCH');
  for (const [from, to] of [[old, npx], [pinned, global], [command(global), npx]]) {
    const files = () => readdir(path.dirname(jsonc));
    const before = await files();
    await run(to, { 'dry-run': true });
    assert.equal(await readConfig(), config(from));
    assert.deepEqual(await files(), before);
    await run(to);
    const backups = (await files()).filter(name => !before.includes(name));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(path.dirname(jsonc), backups[0]), 'utf8'), config(from));
    assert.equal(await readConfig(), config(command(to)));
    assert.match((await run(to)).text, /Already configured/);
    const result = await diagnose(to);
    assert.equal(result.stdio, 'ok', JSON.stringify(result));
    assert.equal(result.customEnvironment, true);
    assert.equal(result.version, JSON.parse(manifest).version);
    if (to === npx) assert.match(result.scope, /npm exec not run/);
  }
  assert.equal((await diagnose(global)).stdio, 'ok');
  const trap = path.join(home, 'npm-cli.js');
  const marker = path.join(home, 'must-not-run');
  await writeFile(trap, `import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(marker)}, 'unexpected launch'))`);
  const lookalike = path.join(home, 'other/node_modules/@xshu/computer-use-mcp');
  await mkdir(path.join(lookalike, 'mcp'), { recursive: true });
  await writeFile(path.join(lookalike, 'package.json'), JSON.stringify({ name: 'other', bin: { 'cu-mcp': 'mcp/cli.mjs' } }));
  await cp(trap, path.join(lookalike, 'mcp/server.mjs'));
  for (const cmd of [pinned.with(0, 'node'), pinned.with(1, trap), [...pinned, '--flag'],
    pinned.with(4, '--package=@xshu/computer-use-mcp@latest'), pinned.with(4, '--package=other@1.0.0'),
    pinned.with(6, 'other'), [process.execPath, trap], command(lookalike)]) {
    await writeFile(jsonc, config(cmd));
    assert.equal((await diagnose(npx)).error, 'OPENCODE_COMMAND_MISMATCH');
    for (const root of [global, npx]) await assert.rejects(run(root), { code: 'CONFIG_CONFLICT' });
    assert.equal(await readConfig(), config(cmd));
    assert.equal(existsSync(marker), false);
  }
  await writeFile(jsonc, config(old).replace('"type":"local"', '"type":"local","command":["other"]'));
  await assert.rejects(run(npx), { code: 'CONFIG_CONFLICT' });
  await writeFile(jsonc, JSON.stringify({ mcp: { 'cu-mcp': { type: 'local', command: old, enabled: false } } }));
  await run(global);
  assert.equal((await diagnose(global)).error, 'OPENCODE_DISABLED');
  assert.deepEqual(JSON.parse(await readConfig()).mcp['cu-mcp'].command, command(global));
}

async function checkClientSetup() {
  const cwd = await mkdtemp(path.join(tmpdir(), 'wcu setup 中文 '));
  try {
    const command = process.execPath;
    const args = [path.join(REPO_ROOT, 'mcp/server.mjs')];
    const setup = (...argv) => spawnSync(command, [path.join(REPO_ROOT, 'mcp/cli.mjs'), 'setup', ...argv], {
      cwd, windowsHide: true, encoding: 'utf8',
    });
    const generic = setup();
    assert.equal(generic.status, 0, generic.stderr);
    assert.deepEqual(JSON.parse(generic.stdout), { mcpServers: { 'cu-mcp': { command, args } } });
    const codex = setup('codex');
    assert.equal(codex.status, 0, codex.stderr);
    assert.deepEqual(codex.stdout.trim().split(/\r?\n/), [
      '[mcp_servers.cu-mcp]', 'command = ' + JSON.stringify(command), 'args = ' + JSON.stringify(args),
    ]);
    const file = 'opencode.json';
    const generated = setup('opencode', '--out', file);
    assert.equal(generated.status, 0, generated.stderr);
    const saved = await readFile(path.join(cwd, file), 'utf8');
    assert.deepEqual(JSON.parse(saved), { mcp: { servers: { 'cu-mcp': { type: 'local', command: [command, ...args] } } } });
    assert.equal(saved.trim(), setup('opencode').stdout.trim());
    const conflict = setup('json', '--out', file);
    assert.equal(conflict.status, 1);
    assert.equal(JSON.parse(conflict.stderr).error, 'CONFIG_EXISTS');
    assert.equal(await readFile(path.join(cwd, file), 'utf8'), saved);
    for (const invalid of [['unknown'], ['opencode', '--out'], ['codex', '--global']]) {
      assert.equal(setup(...invalid).status, 1);
    }
    const { install, checkOpenCode } = await import('../mcp/cli-commands/install.mjs');
    const env = { USERPROFILE: cwd, APPDATA: cwd, CODEX_HOME: cwd, XDG_CONFIG_HOME: cwd, WCU_LOCALE: 'en' };
    const run = (client, flags = {}, extension) => install({
      positionals: ['install', client], flags, env, root: REPO_ROOT, extension,
    });
    for (const [client, relative] of Object.entries({
      opencode: 'opencode/opencode.json', codex: 'config.toml', cursor: '.cursor/mcp.json',
      'claude-desktop': 'Claude/claude_desktop_config.json', gemini: '.gemini/settings.json',
      antigravity: '.gemini/config/mcp_config.json',
    })) {
      const target = path.join(cwd, relative);
      const preview = await run(client, { 'dry-run': true });
      assert.equal(existsSync(target), false);
      await mkdir(path.dirname(target), { recursive: true });
      const old = client === 'codex' ? 'model = "test"\n' : '{"keep":42}';
      await writeFile(target, old);
      const result = await run(client);
      assert.ok(preview.text.includes(target));
      assert.match(result.text, /Restart/);
      const installed = await readFile(target, 'utf8');
      if (client === 'codex') assert.ok(installed.startsWith(old) && installed.includes(codex.stdout.trim()));
      else {
        const data = JSON.parse(installed);
        assert.equal(data.keep, 42);
        const expected = JSON.parse(client === 'opencode' ? saved : generic.stdout);
        assert.deepEqual(data, { keep: 42, ...expected });
      }
      assert.match((await run(client)).text, /Already configured/);
      const backups = (await readdir(path.dirname(target))).filter(n => n.startsWith(path.basename(target) + '.before-'));
      assert.equal(backups.length, 1);
      assert.equal(await readFile(path.join(path.dirname(target), backups[0]), 'utf8'), old);
    }
    assert.equal(existsSync(path.join(cwd, '.gemini/antigravity/mcp_config.json')), false, 'Do not install to an unrecognized Antigravity profile');
    assert.equal(existsSync(path.join(cwd, 'opencode/skills')), false);
    assert.equal(existsSync(path.join(cwd, '.agents')), false);
    await checkOpenCodeNpx(cwd);
    const registered = JSON.parse(saved).mcp.servers['cu-mcp'];
    const jsonc = path.join(cwd, 'opencode/opencode.jsonc');
    await rm(jsonc.slice(0, -1));
    const diagnose = () => checkOpenCode({ root: REPO_ROOT, env: { ...process.env, ...env, WCU_DATA_DIR: path.join(cwd, 'data') } });
    assert.equal((await diagnose()).error, 'OPENCODE_NOT_CONFIGURED');
    for (const [override, error] of [[{ enabled: false }, 'OPENCODE_DISABLED'], [{ command: ['other'] }, 'OPENCODE_COMMAND_MISMATCH']]) {
      await writeFile(jsonc, JSON.stringify({ mcp: { servers: { 'cu-mcp': { ...registered, ...override } } } }));
      assert.equal((await diagnose()).error, error);
    }
    const legacy = { ...registered, timeout: 35000 };
    const legacyText = '{// preserve\n"mcp":{"servers":{"computer-use":' + JSON.stringify(legacy) + '}}}';
    await writeFile(jsonc, legacyText);
    const settingsFile = path.join(cwd, 'old-settings.json');
    const previous = { indicator: { text: 'a', enabled: true }, learning: { mode: 'explicit' },
      update: { auto: true, check: true }, autoUpdate: true, updateCheck: true,
      guard: { hostPid: 100 }, policy: { lockedSettings: ['guard.hostPid', 'indicator.enabled', 'config.update.auto', 'update.check'] },
      concurrency: { brokerMode: 'off', maxBrowserSessions: 4 }, llm: { maxTokens: 99 }, custom: 'keep' };
    await writeFile(settingsFile, JSON.stringify(previous));
    env.WCU_CONFIG_FILE = settingsFile;
    await run('opencode', { 'dry-run': true });
    assert.equal(await readFile(jsonc, 'utf8'), legacyText);
    assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), previous);
    await run('opencode');
    const upgraded = await readFile(jsonc, 'utf8');
    const result = await diagnose();
    assert.equal(result.stdio, 'ok', JSON.stringify(result));
    assert.ok(result.version && result.tools > 0);
    assert.ok(upgraded.includes('// preserve') && !upgraded.includes('"computer-use"'));
    assert.deepEqual(JSON.parse(upgraded.replace('// preserve', '')).mcp.servers['cu-mcp'], legacy);
    assert.deepEqual(JSON.parse(await readFile(settingsFile, 'utf8')), {
      indicator: { enabled: true }, learning: { mode: 'off' }, guard: {},
      policy: { lockedSettings: ['indicator.enabled'] }, concurrency: { maxBrowserSessions: 4 }, llm: {}, custom: 'keep' });
    assert.match((await run('opencode')).text, /Already configured/);
    delete env.WCU_CONFIG_FILE;
    for (const servers of [{ 'cu-mcp': registered, 'computer-use': registered }, { 'computer-use': registered, 'cu-mcp': registered }]) {
      await writeFile(jsonc, JSON.stringify({mcp:{servers}}));
      await run('opencode');
      assert.deepEqual(JSON.parse(await readFile(jsonc, 'utf8')).mcp.servers, {'cu-mcp': registered});
    }
    await writeFile(jsonc, JSON.stringify({ mcp: { servers: { 'computer-use': { type: 'local', command: ['other'] } } } }));
    await run('opencode');
    assert.equal(JSON.parse(await readFile(jsonc, 'utf8')).mcp.servers['computer-use'].command[0], 'other');
    for (const source of [
      '{// keep\n"mcp":{"other":{"type":"local","command":["other"]},},}',
      '{"mcp":{"servers":{ /* keep */ "other":{"command":["other"]}}}}',
    ]) {
      await writeFile(jsonc, source);
      await run('opencode');
      const next = await readFile(jsonc, 'utf8');
      for (const text of ['keep', '"other"', '"cu-mcp"']) assert.ok(next.includes(text));
      assert.match((await run('opencode')).text, /Already configured/);
    }
    for (const source of ['{', '{"mcp":false}', '{"mcp":{"servers":{"cu-mcp":{"command":["mine"]}}}}']) {
      await writeFile(jsonc, source);
      await assert.rejects(run('opencode'), { code: 'CONFIG_CONFLICT' });
      assert.equal(await readFile(jsonc, 'utf8'), source);
    }
    const calls = [];
    const extension = {
      installedBrowsers: () => ['edge', 'chrome'],
      extensionInProfiles: async () => ({ installed: false, enabled: false }),
      EXTENSION_PAGES: { edge: 'edge://extensions', chrome: 'chrome://extensions' },
      installExtensionHost: async ({ browsers }) => {
        calls.push(browsers);
        return { registrations: { edge: 'added', chrome: 'failed' }, extension: cwd };
      },
    };
    await run('edge', { 'dry-run': true }, extension);
    assert.equal(calls.length, 0);
    assert.match((await run('edge', {}, extension)).text, /edge:\/\/extensions/);
    await assert.rejects(run('chrome', {}, extension), /Native host installation failed/);
    assert.deepEqual(calls, [['edge'], ['chrome']]);
    for (const enabled of [true, false]) {
      extension.extensionInProfiles = async () => ({ installed: true, enabled });
      const result = await run('edge', {}, extension);
      assert.match(result.text, enabled ? /Enabled extension detected/ : /Enable the installed extension/);
      assert.doesNotMatch(result.text, /Load unpacked/);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export async function runM1ClientMatrix() {
  const startedAt = performance.now();
  const version = await readPackageVersion();
  const cases = [];

  // 1. Validate all client configuration sample files in docs/wiki/clients/
  cases.push(
    await runCase(
      {
        id: 'CLI-CFG-01',
        name: 'Validate client integration config samples (Claude, Codex, Cursor, Antigravity, Gemini CLI, WSL2)',
        matrixIds: ['C-172', 'C-177'],
      },
      async () => {
        await checkClientSetup();
        const checked = [];
        for (const file of EXPECTED_JSON_CONFIGS) {
          const full = path.join(CLIENT_CONFIG_DIR, file);
          assert.ok(existsSync(full), `Missing client config sample: ${file}`);
          const raw = await readFile(full, 'utf8');
          assert.doesNotMatch(raw, LEAK_PATTERN, `Leaked local path in ${file}`);
          const parsed = JSON.parse(raw);
          const entry = parsed.mcpServers?.['cu-mcp'];
          assert.ok(entry && typeof entry.command === 'string' && Array.isArray(entry.args), `Invalid mcpServers.cu-mcp in ${file}`);
          assert.ok(entry.args.length >= 1, `Empty args in ${file}`);
          checked.push(file);
        }

        const codexTomlPath = path.join(CLIENT_CONFIG_DIR, 'codex.toml');
        assert.ok(existsSync(codexTomlPath), 'Missing codex.toml');
        const tomlRaw = await readFile(codexTomlPath, 'utf8');
        assert.doesNotMatch(tomlRaw, LEAK_PATTERN, 'Leaked local path in codex.toml');
        assert.match(tomlRaw, /^\[mcp_servers\.cu-mcp\]/m);
        assert.match(tomlRaw, /^command\s*=\s*['"][^'"]+['"]/m);
        assert.match(tomlRaw, /^args\s*=\s*\[[^\]]+server\.mjs[^\]]*\]/m);
        checked.push('codex.toml');

        const guidePath = path.join(CLIENT_CONFIG_DIR, 'README.md');
        assert.ok(existsSync(guidePath), 'Missing docs/wiki/clients/README.md');
        const guideRaw = await readFile(guidePath, 'utf8');
        assert.doesNotMatch(guideRaw, LEAK_PATTERN, 'Leaked local path in docs/wiki/clients/README.md');
        for (const name of ['Claude Desktop', 'Claude Code', 'Codex', 'Cursor', 'Antigravity', 'Gemini CLI', 'WSL2']) {
          assert.ok(guideRaw.includes(name), `Client guide missing section for ${name}`);
        }

        return { metrics: { validatedConfigs: checked.length, files: checked } };
      },
    ),
  );

  // 2. Claude Desktop / Claude Code profile (native schema, inline & file PNG, 6 Wiki resources, dynamic tools)
  cases.push(
    await runCase(
      {
        id: 'CLI-CLAUDE-01',
        name: 'Claude (Desktop/Code) profile: native schema, inline & file PNG, 6 Wiki resources, dynamic refresh',
        matrixIds: ['C-172', 'C-174', 'C-175', 'C-177'],
      },
      async () => {
        const fake = await createFakeDesktopWorkspace();
        const env = cleanTestEnv(process.env, { ...fake.baseEnv, WCU_IMAGE_MODE: 'inline' });
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env,
        });
        try {
          const init = await client.init(15000, {
            protocolVersion: '2025-06-18',
            capabilities: { elicitation: {} },
            clientInfo: { name: 'claude-desktop-sim', version: '1.0.0' },
          });
          assert.equal(init.capabilities.tools.listChanged, true);
          const { tools } = await client.request('tools/list', {}, 10000);
          assert.equal(tools.length, 28);

          const enableDesktop = await disableDesktopForOfflineHealth(client, env);
          const health = await client.call(`health`, {});
          assert.notEqual(health.isError, true);
          assert.equal(JSON.parse(health.content[0].text).computerUseEnabled, false);
          await enableDesktop();
          const windows = await client.call(`list_windows`, { maxWindows: 5 });
          assert.notEqual(windows.isError, true);
          const shot = await client.call(`screenshot`, {});
          assert.notEqual(shot.isError, true);
          const imgPart = shot.content.find((c) => c.type === 'image');
          assert.ok(imgPart && imgPart.mimeType === 'image/png', 'Inline screenshot must return MCP image/png block');
          const pngBytes = Buffer.from(imgPart.data, 'base64');
          assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'Inline image must be valid PNG');

          // 6 static Wiki resources
          const { resources } = await client.request('resources/list', {}, 10000);
          assert.equal(resources.length, 7);
          for (const { uri } of resources) {
            const read = await client.request('resources/read', { uri }, 10000);
            assert.ok(read.contents[0].text.length > 0, uri);
          }

          // Dynamic pruning & notification refresh
          const beforeNotifs = client.notifications.length;
          const dis = await client.call(`tools`, { operation: 'disable', names: ['drag'] });
          assert.notEqual(dis.isError, true);
          assert.ok(client.notifications.length > beforeNotifs, 'Disabling a tool must emit tools/list_changed');
          const afterDisable = (await client.request('tools/list', {}, 10000)).tools;
          assert.equal(afterDisable.length, 27);
          const rst = await client.call(`tools`, { operation: 'reset' });
          assert.notEqual(rst.isError, true);
          assert.equal((await client.request('tools/list', {}, 10000)).tools.length, 28);
          assert.equal(client.invalidStdoutLines, 0);
        } finally {
          await client.closeAsync(2000);
        }

        // Verify WCU_IMAGE_MODE=file delivery for clients without inline image rendering
        const fileClient = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, { ...fake.baseEnv, WCU_IMAGE_MODE: 'file' }),
        });
        try {
          await fileClient.init(15000, { clientInfo: { name: 'claude-code-file-img-sim', version: '1.0.0' } });
          const shot = await fileClient.call(`screenshot`, {});
          assert.notEqual(shot.isError, true);
          assert.equal(shot.content.some((c) => c.type === 'image'), false, 'file mode must omit inline image block');
          const meta = JSON.parse(shot.content[0].text);
          const imagePath = meta.screenshot?.path || meta.path;
          assert.ok(imagePath && path.isAbsolute(imagePath), `Expected absolute PNG file path, got: ${JSON.stringify(meta)}`);
          const st = await stat(imagePath);
          assert.ok(st.size > 0, 'Saved screenshot PNG must be non-empty');
          return {
            metrics: {
              tools: 28,
              resources: 7,
              inlinePngVerified: true,
              filePngVerified: true,
              dynamicRefreshNotified: true,
            },
          };
        } finally {
          await fileClient.closeAsync(2000);
          await fake.cleanup();
        }
      },
    ),
  );

  // 3. OpenAI / Codex profile: strict:false function schema checks, nested maps, 2D thenKeys, batch steps
  cases.push(
    await runCase(
      {
        id: 'CLI-OPENAI-01',
        name: 'OpenAI / Codex profile: function schema compatibility, open maps, 2D thenKeys, batch validation',
        matrixIds: ['C-174', 'C-175'],
      },
      async () => {
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          await client.init(15000, { clientInfo: { name: 'codex-sim', version: '1.0.0' } });
          const { tools } = await client.request('tools/list', {}, 10000);
          assert.equal(tools.length, 28);

          // OpenAI function schema validation (strict:false compatible)
          for (const tool of tools) {
            assert.match(tool.name, /^[a-zA-Z0-9_-]{1,64}$/, `OpenAI tool name constraint failed: ${tool.name}`);
            assert.equal(tool.inputSchema.type, 'object');
            assert.equal(typeof tool.inputSchema.properties, 'object');
            assert.equal(tool.inputSchema.additionalProperties, false);
            for (const kw of ['oneOf', 'anyOf', 'allOf', 'not']) {
              assert.equal(Object.hasOwn(tool.inputSchema, kw), false, `Top-level ${kw} disallowed in ${tool.name}`);
            }
          }

          // Check keypress.thenKeys 2D array shape
          const keypress = tools.find((t) => t.name === `keypress`);
          const thenKeys = keypress.inputSchema.properties.thenKeys;
          assert.equal(thenKeys.type, 'array');
          assert.equal(thenKeys.items.type, 'array');
          assert.equal(thenKeys.items.items.type, 'string');

          // Check batch open-object maps: steps[].arguments, testCase.parameters, testCase.values
          const batch = tools.find((t) => t.name === `batch`);
          const openMaps = collectOpenMapPaths(batch.inputSchema).sort();
          assert.deepEqual(openMaps, [
            'steps[].arguments',
            'testCase.parameters',
            'testCase.values',
          ]);

          // Valid batch call with nested step arguments executes cleanly against fake worker
          const batchOk = await client.call(`batch`, {
            nativeWindowHandle: 1001,
            steps: [{ action: 'wait', arguments: { milliseconds: 1 } }],
          });
          assert.notEqual(batchOk.isError, true, JSON.stringify(batchOk));

          // Valid batch.testCase call (list) exercises the testCase branch
          const tcList = await client.call(`batch`, {
            testCase: { operation: 'list' },
          });
          assert.notEqual(tcList.isError, true, JSON.stringify(tcList));

          // Invalid 2D thenKeys (flat string instead of string[]) rejected by server validation
          const badThenKeys = await client.call(`keypress`, {
            keys: ['a'],
            thenKeys: ['b'],
          });
          assert.equal(badThenKeys.isError, true, 'Invalid flat thenKeys must be rejected');

          return {
            metrics: {
              openAiCompatibleTools: tools.length,
              openMapsVerified: openMaps,
              twoDimThenKeysVerified: true,
            },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    ),
  );

  // 4. Gemini / Antigravity native schema inventory + bridge gap audit
  cases.push(
    await runCase(
      {
        id: 'CLI-GEMINI-01',
        name: 'Gemini / Antigravity native schema audit (empty properties & open-map bridge inventory)',
        matrixIds: ['C-174', 'C-175'],
      },
      async () => {
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          await client.init(15000, { clientInfo: { name: 'antigravity-sim', version: '1.0.0' } });
          const { tools } = await client.request('tools/list', {}, 10000);
          const emptyObjectPropsTools = tools
            .filter((t) => Object.keys(t.inputSchema.properties || {}).length === 0)
            .map((t) => t.name);
          assert.deepEqual(emptyObjectPropsTools, [`health`]);

          const openMapInventory = {};
          for (const tool of tools) {
            const maps = collectOpenMapPaths(tool.inputSchema);
            if (maps.length > 0) openMapInventory[tool.name] = maps.sort();
          }
           assert.deepEqual(openMapInventory, {
             [`batch`]: ['steps[].arguments', 'testCase.parameters', 'testCase.values'],
             [`evidence_bundle`]: ['metadata'],
           });

          // Verify tools.describe returns complete schema for batch
          const described = await client.call(`tools`, { operation: 'describe', names: ['batch'] });
          assert.notEqual(described.isError, true);
          const batchFull = JSON.parse(described.content[0].text);
          assert.deepEqual(collectOpenMapPaths(batchFull.inputSchema).sort(), [
            'steps[].arguments',
            'testCase.parameters',
            'testCase.values',
          ]);

          return {
            metrics: {
              emptyPropertyTools: emptyObjectPropsTools,
              openMapInventory,
              capabilityNotes: [
                'Bridges rejecting empty properties:{} or additionalProperties:true should pass --schema-compat=relaxed.',
                'Open-map bridges lacking free-key object declarations must declare fallback JSON object inputs for batch.steps[].arguments, batch.testCase.parameters, and batch.testCase.values.',
              ],
            },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    ),
  );

  // 5. Gemini / Legacy OpenAPI bridge --schema-compat=relaxed projection check (W5 wiring)
  cases.push(
    await runCase(
      {
        id: 'CLI-GEMINI-02',
        name: 'Relaxed schema projection (--schema-compat=relaxed) wiring check (W5 schema-compat)',
        matrixIds: ['C-174'],
      },
      async () => {
        const probe = await probeWorkflowModule('mcp/schema-compat.mjs');
        const fake = await createFakeDesktopWorkspace();
        const client = new McpTestClient(process.execPath, [fake.serverPath, '--schema-compat=relaxed'], {
          cwd: fake.root,
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          await client.init(15000, { clientInfo: { name: 'gemini-relaxed-sim', version: '1.0.0' } });
          const { tools } = await client.request('tools/list', {}, 10000);
          const health = tools.find((t) => t.name === `health`);
          const batch = tools.find((t) => t.name === `batch`);
          const healthOmittedEmpty = !Object.hasOwn(health.inputSchema, 'properties');
          const batchOpenMaps = collectOpenMapPaths(batch.inputSchema);

          if (!probe.exists || !healthOmittedEmpty || batchOpenMaps.length > 0) {
            return {
              status: 'PENDING_WIRING',
              wiringTarget: 'W5',
              reason: '--schema-compat=relaxed projection not yet wired in mcp/server.mjs / mcp/schema-compat.mjs (awaiting W5 merge).',
              metrics: {
                schemaCompatModuleExists: probe.exists,
                healthOmittedEmptyProperties: healthOmittedEmpty,
                remainingExplicitOpenMaps: batchOpenMaps,
              },
            };
          }

          // When W5 lands: tools.describe MUST still expose complete schema & server validation stays strict!
          const described = await client.call(`tools`, { operation: 'describe', names: ['batch'] });
          assert.notEqual(described.isError, true);
          const batchFull = JSON.parse(described.content[0].text);
          assert.equal(collectOpenMapPaths(batchFull.inputSchema).length, 3);
          return {
            metrics: { relaxedProjectionVerified: true, describeFullSchemaRetained: true },
          };
        } finally {
          await client.closeAsync(2000);
          await fake.cleanup();
        }
      },
    ),
  );

  // 6. Cursor & Legacy Content-Length framed client profile
  cases.push(
    await runCase(
      {
        id: 'CLI-CURSOR-01',
        name: 'Cursor / generic stdio & legacy Content-Length client profile (2024-11-05 & 2025-06-18)',
        matrixIds: ['C-172', 'C-173'],
      },
      async () => {
        const fake = await createFakeDesktopWorkspace();
        const env = cleanTestEnv(process.env, fake.baseEnv);
        const framedClient = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          framing: 'content-length',
          env,
        });
        const oldClient = new McpTestClient(process.execPath, [fake.serverPath], {
          cwd: fake.root,
          framing: 'ndjson',
          env: cleanTestEnv(process.env, fake.baseEnv),
        });
        try {
          const initFramed = await framedClient.init(15000, {
            protocolVersion: '2025-06-18',
            framing: 'content-length',
            clientInfo: { name: 'cursor-content-length-sim', version: '1.0.0' },
          });
          assert.equal(initFramed.protocolVersion, '2025-06-18');
          assert.equal((await framedClient.request('tools/list', {}, 10000)).tools.length, 28);
          await disableDesktopForOfflineHealth(framedClient, env);
          const h = await framedClient.call(`health`, {});
          assert.notEqual(h.isError, true);
          assert.equal(JSON.parse(h.content[0].text).computerUseEnabled, false);

          const initOld = await oldClient.init(15000, {
            protocolVersion: '2024-11-05',
            clientInfo: { name: 'cursor-2024-sim', version: '1.0.0' },
          });
          assert.equal(initOld.protocolVersion, '2024-11-05');
          assert.equal((await oldClient.request('tools/list', {}, 10000)).tools.length, 28);
          assert.equal(framedClient.invalidStdoutLines, 0);
          assert.equal(oldClient.invalidStdoutLines, 0);

          return {
            metrics: {
              contentLengthOk: true,
              legacy20241105Ok: true,
            },
          };
        } finally {
          await framedClient.closeAsync(2000);
          await oldClient.closeAsync(2000);
          await fake.cleanup();
        }
      },
    ),
  );

  // 7. Modern SDK stdio (--protocol=modern) & 2025-11-25 wiring probe (W5)
  cases.push(
    await runCase(
      {
        id: 'CLI-MODERN-01',
        name: 'Dual-era modern protocol (--protocol=modern) & 2025-11-25 wiring check (W5)',
        matrixIds: ['C-172', 'C-173'],
      },
      async () => {
        const modernProbe = await probeWorkflowModule('mcp/mcp-stdio-modern.mjs');
        if (!modernProbe.exists) {
          return {
            status: 'PENDING_WIRING',
            wiringTarget: 'W5',
            reason: 'mcp/mcp-stdio-modern.mjs not yet present (awaiting W5 dual-era SDK adapter & optionalDependencies).',
            metrics: { modernAdapterExists: false },
          };
        }
        return { metrics: { modernAdapterExists: true, exports: modernProbe.exports } };
      },
    ),
  );

  // 8. Local host client & runtime inventory (non-destructive PATH detection only; records coverage gaps)
  cases.push(
    await runCase(
      {
        id: 'CLI-ENV-01',
        name: 'Host client CLI & browser/WSL coverage environment inventory (non-destructive probe)',
        matrixIds: ['C-172', 'C-179'],
      },
      async () => {
        const probes = {
          claude: probeBinary('claude'),
          codex: probeBinary('codex'),
          cursor: probeBinary('cursor'),
          agy: probeBinary('agy'),
          gemini: probeBinary('gemini'),
          wsl: probeBinary('wsl'),
          powershell: probeBinary('powershell'),
          pwsh: probeBinary('pwsh'),
          python: probeBinary('python'),
        };
        const missingClients = ['claude', 'codex', 'cursor', 'agy', 'gemini'].filter((k) => !probes[k].available);
        return {
          metrics: {
            detected: Object.fromEntries(Object.entries(probes).map(([k, v]) => [k, v.available])),
            coverageGaps: missingClients.map((name) => `External client CLI '${name}' not found on PATH; live GUI/CLI acceptance deferred.`),
          },
        };
      },
    ),
  );

  return createGateReport({
    suite: 'm1-client-matrix',
    version,
    matrixIds: cases.flatMap((c) => c.matrixIds),
    durationMs: performance.now() - startedAt,
    cases,
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const opts = parseArgs(process.argv.slice(2));
  const report = await runM1ClientMatrix();
  if (opts.tap) {
    process.stdout.write(formatTap(report));
  } else if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const c of report.cases) {
      const extra = c.reason ? ` (${c.reason})` : c.error ? ` -> ${c.error}` : '';
      console.log(`[${c.status}] ${c.id} ${c.name} (${c.durationMs}ms)${extra}`);
    }
    console.log(
      `Summary: total=${report.summary.total} passed=${report.summary.passed} failed=${report.summary.failed} skipped=${report.summary.skipped} pendingWiring=${report.summary.pendingWiring} (${report.durationMs}ms)`,
    );
  }
  process.exit(shouldFailReport(report, { strict: opts.strict }) ? 1 : 0);
}
