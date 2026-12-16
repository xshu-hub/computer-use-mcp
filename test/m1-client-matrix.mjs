// M1 Client Integration & Schema Compatibility Matrix (W6)
// Validates client config samples, Claude / OpenAI (Codex) / Gemini (Antigravity) /
// Cursor protocol & schema compatibility, inline vs file PNG delivery, dynamic
// catalogue refresh, and local client environment inventory without touching the
// real desktop or external client user configs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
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

const PFX = 'windows_computer_use_';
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
        const checked = [];
        for (const file of EXPECTED_JSON_CONFIGS) {
          const full = path.join(CLIENT_CONFIG_DIR, file);
          assert.ok(existsSync(full), `Missing client config sample: ${file}`);
          const raw = await readFile(full, 'utf8');
          assert.doesNotMatch(raw, LEAK_PATTERN, `Leaked local path in ${file}`);
          const parsed = JSON.parse(raw);
          const entry = parsed.mcpServers?.['computer-use'];
          assert.ok(entry && typeof entry.command === 'string' && Array.isArray(entry.args), `Invalid mcpServers.computer-use in ${file}`);
          assert.ok(entry.args.length >= 1, `Empty args in ${file}`);
          checked.push(file);
        }

        const codexTomlPath = path.join(CLIENT_CONFIG_DIR, 'codex.toml');
        assert.ok(existsSync(codexTomlPath), 'Missing codex.toml');
        const tomlRaw = await readFile(codexTomlPath, 'utf8');
        assert.doesNotMatch(tomlRaw, LEAK_PATTERN, 'Leaked local path in codex.toml');
        assert.match(tomlRaw, /^\[mcp_servers\.computer-use\]/m);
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
          assert.equal(tools.length, 26);

          const enableDesktop = await disableDesktopForOfflineHealth(client, env);
          const health = await client.call(`${PFX}health`, {});
          assert.notEqual(health.isError, true);
          assert.equal(JSON.parse(health.content[0].text).computerUseEnabled, false);
          await enableDesktop();
          const windows = await client.call(`${PFX}list_windows`, { maxWindows: 5 });
          assert.notEqual(windows.isError, true);
          const shot = await client.call(`${PFX}screenshot`, {});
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
          const dis = await client.call(`${PFX}tools`, { operation: 'disable', names: ['drag'] });
          assert.notEqual(dis.isError, true);
          assert.ok(client.notifications.length > beforeNotifs, 'Disabling a tool must emit tools/list_changed');
          const afterDisable = (await client.request('tools/list', {}, 10000)).tools;
          assert.equal(afterDisable.length, 25);
          const rst = await client.call(`${PFX}tools`, { operation: 'reset' });
          assert.notEqual(rst.isError, true);
          assert.equal((await client.request('tools/list', {}, 10000)).tools.length, 26);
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
          const shot = await fileClient.call(`${PFX}screenshot`, {});
          assert.notEqual(shot.isError, true);
          assert.equal(shot.content.some((c) => c.type === 'image'), false, 'file mode must omit inline image block');
          const meta = JSON.parse(shot.content[0].text);
          const imagePath = meta.screenshot?.path || meta.path;
          assert.ok(imagePath && path.isAbsolute(imagePath), `Expected absolute PNG file path, got: ${JSON.stringify(meta)}`);
          const st = await stat(imagePath);
          assert.ok(st.size > 0, 'Saved screenshot PNG must be non-empty');
          return {
            metrics: {
              tools: 26,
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
          assert.equal(tools.length, 26);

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
          const keypress = tools.find((t) => t.name === `${PFX}keypress`);
          const thenKeys = keypress.inputSchema.properties.thenKeys;
          assert.equal(thenKeys.type, 'array');
          assert.equal(thenKeys.items.type, 'array');
          assert.equal(thenKeys.items.items.type, 'string');

          // Check batch open-object maps: steps[].arguments, testCase.parameters, testCase.values
          const batch = tools.find((t) => t.name === `${PFX}batch`);
          const openMaps = collectOpenMapPaths(batch.inputSchema).sort();
          assert.deepEqual(openMaps, [
            'steps[].arguments',
            'testCase.parameters',
            'testCase.values',
          ]);

          // Valid batch call with nested step arguments executes cleanly against fake worker
          const batchOk = await client.call(`${PFX}batch`, {
            nativeWindowHandle: 1001,
            steps: [{ action: 'wait', arguments: { milliseconds: 1 } }],
          });
          assert.notEqual(batchOk.isError, true, JSON.stringify(batchOk));

          // Valid batch.testCase call (list) exercises the testCase branch
          const tcList = await client.call(`${PFX}batch`, {
            testCase: { operation: 'list' },
          });
          assert.notEqual(tcList.isError, true, JSON.stringify(tcList));

          // Invalid 2D thenKeys (flat string instead of string[]) rejected by server validation
          const badThenKeys = await client.call(`${PFX}keypress`, {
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
          assert.deepEqual(emptyObjectPropsTools, [`${PFX}health`]);

          const openMapInventory = {};
          for (const tool of tools) {
            const maps = collectOpenMapPaths(tool.inputSchema);
            if (maps.length > 0) openMapInventory[tool.name] = maps.sort();
          }
          assert.deepEqual(openMapInventory, {
            [`${PFX}batch`]: ['steps[].arguments', 'testCase.parameters', 'testCase.values'],
          });

          // Verify tools.describe returns complete schema for batch
          const described = await client.call(`${PFX}tools`, { operation: 'describe', names: ['batch'] });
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
          const health = tools.find((t) => t.name === `${PFX}health`);
          const batch = tools.find((t) => t.name === `${PFX}batch`);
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
          const described = await client.call(`${PFX}tools`, { operation: 'describe', names: ['batch'] });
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
          assert.equal((await framedClient.request('tools/list', {}, 10000)).tools.length, 26);
          await disableDesktopForOfflineHealth(framedClient, env);
          const h = await framedClient.call(`${PFX}health`, {});
          assert.notEqual(h.isError, true);
          assert.equal(JSON.parse(h.content[0].text).computerUseEnabled, false);

          const initOld = await oldClient.init(15000, {
            protocolVersion: '2024-11-05',
            clientInfo: { name: 'cursor-2024-sim', version: '1.0.0' },
          });
          assert.equal(initOld.protocolVersion, '2024-11-05');
          assert.equal((await oldClient.request('tools/list', {}, 10000)).tools.length, 26);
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
