// Multi-client MCP protocol negotiation & framing compatibility fixture
// Zero desktop input.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { McpTestClient } from './mcp-test-client.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const LEGACY_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

export async function runPeerCompatibility({ strict = false } = {}) {
  const started = performance.now();
  const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));

  // 1. Manifest & lockfile hygiene
  assert.equal(lock.version, pkg.version, 'package-lock.json version must match package.json');
  assert.equal(pkg.engines?.node, '>=22', 'engines.node must require Node >= 22');
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'Default runtime must have zero third-party dependencies');
  assert.equal(Object.keys(pkg.peerDependencies || {}).length, 0, 'Standalone package must not require host peerDependencies');

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'wcu-peer-compat-'));
  const serverPath = path.join(REPO_ROOT, 'mcp', 'server.mjs');
  const baseEnv = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(?:WCU_|NODE_OPTIONS$)/i.test(k)),
  );
  const env = {
    ...baseEnv,
    NODE_ENV: 'test',
    WCU_DATA_DIR: tmp,
    WCU_TEST_NO_TAKEOVER: '1',
    WCU_INDICATOR: '0',
    WCU_BROWSER_LANE: 'off',
  };

  try {
    const negotiations = [];

    // 2. Legacy protocol versions over NDJSON
    for (const requested of LEGACY_VERSIONS) {
      const client = new McpTestClient(process.execPath, [serverPath], { cwd: tmp, env, framing: 'ndjson' });
      try {
        const init = await client.init(15000, { protocolVersion: requested });
        assert.equal(init.protocolVersion, requested, `Expected server to negotiate ${requested}`);
        const ping = await client.request('ping', {}, 5000);
        assert.deepEqual(ping, {});
        assert.equal(client.invalidStdoutLines, 0);
        negotiations.push({ requested, negotiated: init.protocolVersion, framing: 'ndjson', ok: true });
      } finally {
        await client.closeAsync(2000);
      }
    }

    // 3. Legacy Content-Length framing compatibility (C-173)
    {
      const client = new McpTestClient(process.execPath, [serverPath], { cwd: tmp, env, framing: 'content-length' });
      try {
        const init = await client.init(15000, {
          protocolVersion: '2025-06-18',
          framing: 'content-length',
          capabilities: { elicitation: {}, sampling: {} },
          clientInfo: { name: 'legacy-framed-client', version: '1.0.0' },
        });
        assert.equal(init.protocolVersion, '2025-06-18');
        const { tools } = await client.request('tools/list', {}, 15000);
        assert.equal(tools.length, 26);
        const { resources } = await client.request('resources/list', {}, 15000);
        assert.equal(resources.length, 7);
        assert.equal(client.invalidStdoutLines, 0);
        negotiations.push({ requested: '2025-06-18', negotiated: init.protocolVersion, framing: 'content-length', ok: true });
      } finally {
        await client.closeAsync(2000);
      }
    }

    // 4. Unknown future protocol version gracefully falls back to latest supported
    {
      const client = new McpTestClient(process.execPath, [serverPath], { cwd: tmp, env });
      try {
        const init = await client.init(15000, { protocolVersion: '2099-01-01' });
        assert.ok(typeof init.protocolVersion === 'string' && init.protocolVersion.length === 10);
        negotiations.push({ requested: '2099-01-01', negotiated: init.protocolVersion, fallback: true, ok: true });
      } finally {
        await client.closeAsync(2000);
      }
    }

    // 5. W5 wiring probes: 2025-11-25 negotiation & optional modern SDK stdio entry
    let negotiated20251125 = null;
    {
      const client = new McpTestClient(process.execPath, [serverPath], { cwd: tmp, env });
      try {
        const init = await client.init(15000, {
          protocolVersion: '2025-11-25',
          capabilities: { elicitation: {}, sampling: {} },
        });
        negotiated20251125 = init.protocolVersion;
      } finally {
        await client.closeAsync(2000);
      }
    }
    const supports20251125 = negotiated20251125 === '2025-11-25';
    const modernAdapterPresent = existsSync(path.join(REPO_ROOT, 'mcp', 'mcp-stdio-modern.mjs'));

    const pendingWiring = [];
    if (!supports20251125) {
      pendingWiring.push({ target: 'W5', feature: 'protocol-2025-11-25', observed: negotiated20251125 });
    }
    if (!modernAdapterPresent) {
      pendingWiring.push({ target: 'W5', feature: 'mcp-stdio-modern.mjs (--protocol=modern)' });
    }

    const passed = strict ? pendingWiring.length === 0 : true;
    return {
      passed,
      suite: 'peer-compatibility',
      version: pkg.version,
      lockAligned: true,
      zeroRuntimeDependencies: true,
      contentLengthFraming: true,
      supports20251125,
      modernAdapterPresent,
      pendingWiring,
      negotiations,
      durationMs: Math.round(performance.now() - started),
    };
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const strict = process.argv.includes('--strict');
  const report = await runPeerCompatibility({ strict });
  console.log(JSON.stringify(report));
  if (!report.passed) process.exit(1);
}
