// Standalone MCP entry, tool catalogue, and Wiki resource discovery fixture
// Zero desktop input.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LITE_TOOL_NAMES, TOOL_NAMES } from '../mcp/catalog.mjs';
import { McpTestClient } from './mcp-test-client.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../', import.meta.url));
const EXPECTED_WIKI_URIS = [
  'computer-use-mcp://wiki/home',
  'computer-use-mcp://wiki/architecture',
  'computer-use-mcp://wiki/windows-platform',
  'computer-use-mcp://wiki/app-technology-matrix',
  'computer-use-mcp://wiki/mcp-tools',
  'computer-use-mcp://wiki/safety',
];
const ANNOTATION_KEYS = ['destructiveHint', 'idempotentHint', 'openWorldHint', 'readOnlyHint'];

export async function runHostClientDiscovery(packageRoot = DEFAULT_ROOT) {
  const started = performance.now();
  const root = path.resolve(packageRoot);
  const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));

  // 1. Standalone entry points and declared package dependencies
  assert.equal(pkg.name, '@xshu/computer-use-mcp');
  assert.equal(pkg.type, 'module');
  assert.deepEqual(Object.keys(pkg.bin), ['cu-mcp'], 'Do not claim another package’s global command');
  for (const binName of Object.keys(pkg.bin)) {
    const rel = pkg.bin?.[binName];
    assert.ok(rel, `Missing package.json bin.${binName}`);
    assert.ok(existsSync(path.join(root, rel)), `bin.${binName} target missing: ${rel}`);
    assert.ok((pkg.files || []).includes(rel), `bin.${binName} target must be in package.json:files: ${rel}`);
  }
  const serverEntry = path.join(root, pkg.bin['cu-mcp']);
  for (const depGroup of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    assert.deepEqual(pkg[depGroup] ?? {}, pkg.wcuPackaging.lockedVersions[depGroup] ?? {},
      'Unexpected runtime dependencies in ' + depGroup);
  }

  // 2. Discover tools and 6 Wiki resources over stdio across presets
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-client-discovery-'));
  try {
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(k)),
    );

    // A management command must terminate on its own and must never start stdio.
    const invoke = (...args) => spawnSync(process.execPath, [serverEntry, ...args], {
      cwd: tmp, windowsHide: true, timeout: 10000, encoding: 'utf8',
      env: { ...baseEnv, WCU_DATA_DIR: tmp, WCU_BROWSER_LANE: 'off', WCU_INDICATOR: '0' },
    });
    const version = invoke('--version');
    assert.equal(version.status, 0, version.stderr);
    assert.equal(JSON.parse(version.stdout).version, pkg.version);
    const help = invoke('browser', '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /browser check/);
    assert.doesNotMatch(help.stdout, /http pair|workflow import/);
    for (const [args, code] of [
      [['unrecognized-command'], 'UNKNOWN_COMMAND'],
      [['serve', '--http', '--stdio'], 'INVALID_ARGUMENTS'],
    ]) {
      const result = invoke(...args);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
      assert.equal(JSON.parse(result.stderr).error, code);
    }

    const discoverPreset = async (label, extraEnv = {}, argv = []) => {
      const client = new McpTestClient(process.execPath, [serverEntry, ...argv], {
        cwd: tmp,
        env: {
          ...baseEnv,
          NODE_ENV: 'test',
          WCU_DATA_DIR: tmp,
          WCU_TEST_NO_TAKEOVER: '1',
          WCU_INDICATOR: '0',
          WCU_BROWSER_LANE: 'off',
          ...extraEnv,
        },
      });
      try {
        const init = await client.init(15000);
        assert.equal(init.serverInfo.name, 'cu-mcp');
        assert.equal(init.serverInfo.title, 'Computer Use MCP');
        const { tools } = await client.request('tools/list', {}, 15000);
        const { resources } = await client.request('resources/list', {}, 15000);
        let wikiBytes = 0;
        if (label === 'full') {
          assert.deepEqual(resources.map((r) => r.uri), [...EXPECTED_WIKI_URIS, 'wcu://learned-recall']);
          for (const res of resources.filter(resource => EXPECTED_WIKI_URIS.includes(resource.uri))) {
            const read = await client.request('resources/read', { uri: res.uri }, 15000);
            assert.equal(read.contents.length, 1);
            const bookmark = res.uri.replace('computer-use-mcp:', 'windows-computer-use:');
            const legacy = await client.request('resources/read', { uri: bookmark }, 15000);
            assert.deepEqual(legacy.contents, [{ ...read.contents[0], uri: bookmark }]);
            assert.ok(read.contents[0].text.length > 50, `Wiki resource unexpectedly short: ${res.uri}`);
            if (res.uri.endsWith('/windows-platform')) {
              assert.equal(res.name, 'Windows Platform and Authorization');
              assert.match(read.contents[0].text, /^# Windows Platform/);
              const alias = 'windows-computer-use://wiki/mac-codex-computer-use';
              const saved = await client.request('resources/read', { uri: alias }, 15000);
              assert.deepEqual(saved.contents, [{ ...read.contents[0], uri: alias }]);
            }
            wikiBytes += Buffer.byteLength(read.contents[0].text, 'utf8');
          }
        }
        for (const tool of tools) {
          assert.ok(TOOL_NAMES.includes(tool.name), tool.name);
          assert.equal(tool.inputSchema?.type, 'object', tool.name);
          assert.equal(tool.inputSchema?.additionalProperties, false, tool.name);
          for (const forbidden of ['oneOf', 'anyOf', 'allOf', 'not']) {
            assert.equal(Object.hasOwn(tool.inputSchema, forbidden), false, `${tool.name} has top-level ${forbidden}`);
          }
          assert.deepEqual(Object.keys(tool.annotations || {}).sort(), ANNOTATION_KEYS, tool.name);
          for (const key of ANNOTATION_KEYS) {
            assert.equal(typeof tool.annotations[key], 'boolean', `${tool.name}.${key}`);
          }
        }
        assert.equal(client.invalidStdoutLines, 0);
        return {
          preset: label,
          protocolVersion: init.protocolVersion,
          toolCount: tools.length,
          resourceCount: resources.length,
          hasInstructions: Boolean(init.instructions),
          ...(wikiBytes ? { wikiBytes } : {}),
        };
      } finally {
        await client.closeAsync(2000);
      }
    };

    const full = await discoverPreset('full');
    assert.equal(full.toolCount, TOOL_NAMES.length);
    const lite = await discoverPreset('lite', { WCU_TOOL_MODE: 'lite' }, ['--protocol', 'legacy', '--schema-compat=native']);
    assert.equal(lite.toolCount, LITE_TOOL_NAMES.length);
    const lazy = await discoverPreset('lazy', { WCU_TOOL_MODE: 'lazy' });
    assert.equal(lazy.toolCount, 1);
    assert.equal(lazy.hasInstructions, true, 'Lazy startup must emit initialize.instructions');
    const custom = await discoverPreset('custom', {
      WCU_TOOL_MODE: 'full',
      WCU_ENABLED_TOOLS: JSON.stringify(['health', 'wait', 'tools']),
    });
    assert.equal(custom.toolCount, 3);

    return {
      passed: true,
      suite: 'host-client-discovery',
      version: pkg.version,
      entry: pkg.bin['cu-mcp'],
      durationMs: Math.round(performance.now() - started),
      presets: { full, lite, lazy, custom },
    };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const report = await runHostClientDiscovery(process.argv[2] || DEFAULT_ROOT);
  console.log(JSON.stringify(report));
}
