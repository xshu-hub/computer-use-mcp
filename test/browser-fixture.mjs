// Each run owns a separate profile, data directory and (on Windows) broker.
// Only the generated test endpoint may receive a shutdown request.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { browserChildEnv } from '../mcp/policy.mjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { computeLatencyStats } from './e2e/concurrency-harness.mjs';

// Match production launch behavior. With a compatibility layer Edge can
// silently relaunch, detaching the real browser from the test's child handle.
export function launchTestChromium(executable, args, { captureStderr = false } = {}) {
  const flags = process.platform === 'win32' ? ['--edge-skip-compat-layer-relaunch'] : [];
  return spawn(executable, [...flags, ...args], {
    env: browserChildEnv(), stdio: captureStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore', windowsHide: true,
  });
}

// Only for the disposable Edge profile used by the unpacked-extension test.
// Edge accepts --load-extension on first launch but disables the development
// install on restart unless the profile opted into developer mode.
export async function enableTestExtensionDevelopment(send) {
  const { targetId } = await send('Target.createTarget', { url: 'edge://extensions/' });
  try {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
    const toggle = () => {
      if (location.href !== 'edge://extensions/') return;
      function find(root) {
        for (const control of root.querySelectorAll('#dev-switch')) {
          if (control.getClientRects().length) return control;
        }
        for (const element of root.querySelectorAll('*')) {
          const nested = element.shadowRoot && find(element.shadowRoot);
          if (nested) return nested;
        }
      }
      const control = find(document);
      if (!control || control.disabled) return;
      if (!control.checked) control.click();
      return control.checked;
    };
    for (let i = 0; i < 50; i++) {
      const { result } = await send('Runtime.evaluate', { expression: '(' + toggle + ')()', returnByValue: true }, sessionId);
      if (result.value === true) return;
      await delay(100);
    }
    assert.fail('Could not enable developer mode in the disposable Edge profile');
  } finally {
    await send('Target.closeTarget', { targetId });
  }
}

export async function browserFixture(mode = 'off', options = {}) {
  assert.ok(mode === 'off' || (mode === 'auto' && process.platform === 'win32'),
    'Use off outside Windows. Only Windows supports isolated test broker endpoints.');
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-browser-fixture-'));
  const fixture = randomBytes(16).toString('hex');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_|WINDOWS_CU_)/i.test(key)));
  Object.assign(env, {
    WCU_BROWSER_PROFILE: path.join(root, 'agent'), WCU_SETTINGS_JSON: JSON.stringify({ browserExtension: false }),
    ...options,
    TEMP: root, TMP: root, WCU_DATA_DIR: root, NODE_ENV: 'test',
    WCU_TEST_NATIVE_FIXTURE: fixture, WCU_TEST_STOP_GROUP: 'wcu-browser-' + fixture, WCU_TEST_DIRECT_ADAPTER: mode === 'off' ? '1' : '0',
    WCU_TEST_NO_TAKEOVER: '1', WCU_INDICATOR: '0', WCU_BROWSER_HEADLESS: '1', WCU_BROWSER_ATTACH_USER: '0',
    WCU_BROWSER_SIGNIN: '0', WCU_RUN_LIVE_DESKTOP: '0',
  });

  async function close() {
    if (mode === 'auto') {
      const { windowsEndpoint } = await import('../mcp/broker-client.mjs');
      const { brokerFixture } = await import('./m2/integration/broker-fixture.mjs');
      const broker = await brokerFixture(env, root);
      assert.equal(broker.startup.paths.controlRoot, path.join(await realpath(root), 'control'));
      assert.ok(windowsEndpoint('broker', broker.identity, undefined, env).endsWith('-test-' + fixture));
      await broker.shutdown();
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
  return { env, close };
}

export function browserWaveStats(samples) {
  return Object.fromEntries([...samples].map(([key, values]) => {
    const { medianMs: median, p95Ms: p95 } = computeLatencyStats(values, { precision: 1 });
    return [key, { median, p95, samples: values.map(value => Math.round(value * 10) / 10) }];
  }));
}
