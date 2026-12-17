// Collect the installed project's observable interfaces. Expected values live
// outside this driver, so a runtime change cannot update the acceptance data.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { McpTestClient } from '../../../test/mcp-test-client.mjs';
import { BrowserScreenshotSlots, BrowserTargetQueue } from '../../../mcp/browser-target-queue.mjs';
import { TOOL_CATALOG } from '../../../mcp/catalog.mjs';
import { loadStartup } from '../../../mcp/config.mjs';
import { validateExperienceRequest } from '../../../mcp/experience.mjs';
import { normalizeContext, validateBrowserSession } from '../../../mcp/scoped-state.mjs';
import { validateCaseRequest } from '../../../mcp/test-cases.mjs';
import {
  SETTINGS_SCHEMA, CONFIG_SCHEMA, FLAT_TO_NESTED_PATH, CONCURRENCY_ENV_MAP,
  STOP_SHORTCUT_PATTERN, BROWSER_SESSION_PATTERN
} from '../../../mcp/settings-schema.mjs';

if (process.argv.length !== 2) throw new Error('This command takes no arguments.');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const parent = path.resolve(os.tmpdir());
const scratch = await mkdtemp(path.join(parent, 'wcu-contract-'));
const clean = Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => !/^(?:WCU_|NODE_|WINDOWS_CU_|HF_|ELECTRON_)/i.test(key)));
const manager = 'tools';
const custom = ['health', 'wait', 'tools'];
const settings = value => ({ WCU_SETTINGS_JSON: JSON.stringify(value) });
const modes = {
  auto: settings({ taskListMode: 'auto' }),
  plan: settings({ taskListMode: 'plan' }),
  lite: { WCU_TOOL_MODE: 'lite' },
  lazy: { WCU_TOOL_MODE: 'lazy' },
  custom: { WCU_TOOL_MODE: 'full', WCU_ENABLED_TOOLS: JSON.stringify(custom) },
  default: {},
  fullPreset: settings({ toolPreset: 'full' }),
  litePreset: settings({ toolPreset: 'lite' }),
  lazyPreset: settings({ toolPreset: 'lazy' }),
  customPreset: settings({ toolPreset: 'custom', enabledTools: custom }),
};

async function observe(mode) {
  const env = {
    ...clean, NODE_ENV: 'test', WCU_DATA_DIR: path.join(scratch, mode),
    WCU_RUN_LIVE_DESKTOP: '0', WCU_TEST_NO_TAKEOVER: '1', WCU_BROKER_MODE: 'off',
    WCU_BROWSER_EXTENSION_SETUP: '0', WCU_LEARNING_MODE: 'auto', ...modes[mode]
  };
  const client = new McpTestClient(process.execPath, [path.join(root, 'mcp', 'server.mjs')], { cwd: root, env });
  try {
    const init = await client.init(10000);
    assert.equal(init.protocolVersion, '2025-06-18');
    const list = (await client.request('tools/list', {}, 10000)).tools;
    const result = { list };
    if (mode === 'auto' || mode === 'plan') {
      const self = await client.call(manager, { operation: 'describe', names: [manager] });
      assert.equal(self.isError, true);
      assert.match(self.content[0].text, /^Unknown tool:/);
      result.detailed = [];
      for (const tool of list) {
        // The manager only describes other tools.
        if (tool.name === manager) continue;
        const response = await client.call(manager, { operation: 'describe', names: [tool.name] });
        assert.notEqual(response.isError, true, response.content[0].text);
        result.detailed.push(JSON.parse(response.content[0].text));
      }
    }
    if (mode === 'lazy' || mode === 'lazyPreset') {
      const enabled = await client.call(manager, { operation: 'enable', names: ['*'] });
      assert.notEqual(enabled.isError, true, enabled.content[0].text);
      result.enabled = (await client.request('tools/list', {}, 10000)).tools;
    }
    return result;
  } finally {
    await client.closeAsync();
    assert.equal(client.invalidStdoutLines, 0);
  }
}

// Exercise startup resolution as well as the declared field definitions.
// Deliberately distinct non-default values expose crossed limit bindings.
function probe(overrides, argv = []) {
  const { config, workMode } = loadStartup({
    env: { ...clean, WCU_DATA_DIR: path.join(scratch, 'startup'), ...overrides }, argv
  });
  return {
    workMode, concurrency: config.concurrency, armEscForBrowser: config.failsafe.armEscForBrowser,
    tools: config.tools, browser: {
      enabled: config.browser.enabled, visible: config.browser.visible,
      signInMode: config.browser.signInMode, signInIsolation: config.browser.signInIsolation
    }, learning: config.learning.mode
  };
}

// Schema constraints alone cannot express the operation/argument combinations
// enforced by these validators. Use synthetic requests without executing them.
function accepts(check) {
  try {
    check();
    return true;
  } catch (error) {
    if (!/^INVALID_(?:TEST_CASE|EXPERIENCE|ARGUMENTS):/.test(error.message)) throw error;
    return false;
  }
}

async function behaviorProbes() {
  const scope = (connectionId, browserSession) => normalizeContext({ connectionId, browserSession }).scopeKey;
  const queue = new BrowserTargetQueue();
  const context = { deadlineAt: Date.now() + 5000 };
  const order = [];
  const release = await queue.acquire('left', { context });
  let busy;
  const next = queue.run('left', { context }, () => order.push('same'));
  try {
    busy = await queue.run('left', { context, mode: 'batch', immediate: true }, () => 'accepted')
      .catch(error => error.code);
    await queue.run('right', { context, immediate: true }, () => order.push('independent'));
  } finally {
    release();
    await next;
  }
  const slots = new BrowserScreenshotSlots();
  let active = 0, peak = 0;
  await Promise.all(Array.from({ length: 4 }, () => slots.run(2, context, async () => {
    peak = Math.max(peak, ++active);
    await setImmediate();
    active--;
  })));
  const valuesRef = 'wcu-ref-' + 'a'.repeat(32);
  const run = { operation: 'run', name: 'Check view', valuesRef };
  const note = { operation: 'save', note: 'Select the first result.' };
  return {
    acceptedSessionNames: ['a', 'A.0_1-', 'z'.repeat(64), 'z'.repeat(65), '.name', 'two words']
      .map(value => accepts(() => validateBrowserSession(value))),
    isolatedConnections: scope('A', 'orders') !== scope('B', 'orders'),
    isolatedSessions: scope('A', 'orders') !== scope('A', 'reports'),
    targetOrder: order, busyBatch: busy, screenshotPeak: peak,
    workflowWithReference: accepts(() => validateCaseRequest(run)),
    workflowWithBothInputs: accepts(() => validateCaseRequest({ ...run, values: {} })),
    listWithName: accepts(() => validateCaseRequest({ operation: 'list', name: 'Check view' })),
    saveWithTarget: accepts(() => validateExperienceRequest(note, { hasTarget: true })),
    saveWithoutTarget: accepts(() => validateExperienceRequest(note, { hasTarget: false })),
    forgetWithText: accepts(() => validateExperienceRequest({ ...note, operation: 'forget', id: '12345678' }, { hasTarget: true }))
  };
}

try {
  const behavior = await behaviorProbes();
  const catalogues = {};
  const names = Object.keys(modes);
  for (let start = 0; start < names.length; start += 2) {
    const pair = names.slice(start, start + 2);
    const results = await Promise.allSettled(pair.map(observe));
    results.forEach((result, index) => {
      if (result.status === 'rejected') throw result.reason;
      catalogues[pair[index]] = result.value;
    });
  }
  const startup = {
    defaults: probe({}),
    configured: probe({
      ...settings({ desktopTarget: 'quiet', browserVisible: true, learningMode: 'auto' }),
      WCU_WORK_MODE: 'fast', WCU_BROWSER_HEADLESS: '1', WCU_LEARNING_MODE: 'off',
      WCU_BROWSER_SIGNIN_MODE: 'allowlist', WCU_BROWSER_SIGNIN_ISOLATION: 'shared',
      WCU_BROWSER_SESSION: 'Orders.batch-2', WCU_MAX_BROWSER_SESSIONS: '3',
      WCU_MAX_TABS_PER_SESSION: '5', WCU_MAX_TOTAL_TABS: '23',
      WCU_MAX_BROWSER_PROCESSES: '2', WCU_MAX_INFLIGHT_BROWSER: '13',
      WCU_MAX_CONCURRENT_SCREENSHOTS: '1', WCU_BROWSER_SESSION_IDLE_MS: '120000',
      WCU_NAMED_BROWSER_VISIBILITY: 'inherit', WCU_CONCURRENT_SIGNIN_POLICY: 'ephemeral_context',
      WCU_DESKTOP_CONTENTION: 'fail_fast', WCU_DESKTOP_QUEUE_TIMEOUT_MS: '4000',
      WCU_DESKTOP_MAX_WAITERS: '7', WCU_ARM_ESC_FOR_BROWSER: '1', WCU_BROKER_MODE: 'off',
      WCU_ENABLED_TOOLS: JSON.stringify(custom)
    }),
    invalid: probe({
      WCU_BROWSER_SESSION: '.invalid', WCU_MAX_BROWSER_SESSIONS: '0',
      WCU_MAX_TABS_PER_SESSION: '33', WCU_MAX_TOTAL_TABS: '129',
      WCU_MAX_BROWSER_PROCESSES: '17', WCU_MAX_INFLIGHT_BROWSER: '65',
      WCU_MAX_CONCURRENT_SCREENSHOTS: '9', WCU_BROWSER_SESSION_IDLE_MS: '59999',
      WCU_NAMED_BROWSER_VISIBILITY: 'invalid', WCU_CONCURRENT_SIGNIN_POLICY: 'invalid',
      WCU_DESKTOP_CONTENTION: 'invalid', WCU_DESKTOP_QUEUE_TIMEOUT_MS: '-1',
      WCU_DESKTOP_MAX_WAITERS: '33', WCU_ARM_ESC_FOR_BROWSER: 'invalid', WCU_BROKER_MODE: 'invalid',
    })
  };
  console.log(JSON.stringify({
    catalogues, behavior, actions: TOOL_CATALOG, settings: SETTINGS_SCHEMA, config: CONFIG_SCHEMA,
    paths: FLAT_TO_NESTED_PATH, concurrency: CONCURRENCY_ENV_MAP, startup,
    patterns: { shortcut: STOP_SHORTCUT_PATTERN.source, browserSession: BROWSER_SESSION_PATTERN.source }
  }));
} finally {
  if (path.dirname(scratch) === parent && path.basename(scratch).startsWith('wcu-contract-')) {
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}
