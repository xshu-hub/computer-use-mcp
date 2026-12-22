// Real, isolated headless browser against the authenticated local management UI.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLocalUiServer, loadUiStrings } from '../../mcp/management-ui.mjs';
import { createRunDomainManager } from '../../mcp/run-domain.mjs';
import { writeEvidenceBundle } from '../../mcp/evidence-bundle.mjs';
import { temporaryChrome } from './temporary-chrome.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-center-'));
const browser = await temporaryChrome(path.join(root, 'browser'));
try {
  await writeEvidenceBundle(path.join(root, 'evidence', 'orders-02'), {
    extraction: { columns: ['Label'], rows: [{ Label: '<b>untrusted</b>' }] },
  });
  for (const locale of ['en', 'zh']) {
    const calls = [];
    const strings = loadUiStrings(locale);
    let connectionId = 'runtime';
    const managementService = {
      principal: 'local-user:fixture',
      async invoke({ command, payload, actor }) {
        assert.equal(actor.source, 'ui');
        if (command === 'config.show') return { ok: true, config: {} };
        if (command === 'session.status') return { ok: true, instanceId: 'fixture', connectionId, browser: true, computerUse: false };
        if (command === 'browser.extension') return { ok: true, diagnostics: { connectedBrowsers: [{ app: 'edge' }] } };
        if (command === 'stop') {
          calls.push(payload);
          return { ok: true, stopped: true, browserSession: payload.browserSession };
        }
        throw Error('Unexpected command ' + command);
      },
    };
    const manager = createRunDomainManager();
    const run = manager.get({ connectionId: 'runtime', browserSession: 'orders' });
    const first = run.beginStep({ tool: 'extract_table' });
    run.finishStep({ stepId: first.stepId, effectState: 'not_applicable', data: {
      browser: 'edge', browserTab: 'tab1', elapsedMs: 172,
      recovery: { required: false, actions: ['fresh_sync'] },
      evidence: { name: 'orders-01', rows: 52, complete: false, checkpointAvailable: true },
      secret: 'private-token',
    } });
    const second = run.beginStep({ tool: 'evidence_bundle' });
    const other = manager.get({ connectionId: 'runtime', browserSession: 'reports' });
    other.beginStep({ tool: 'snapshot' });
    const ui = await createLocalUiServer({ managementService, runDomain: manager, locale, env: { WCU_DATA_DIR: root } });
    let page;
    try {
      page = await browser.page(ui.launchUrl);
      const { click, until, wait, fill, evaluate, query } = page;
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, mobile: false, deviceScaleFactor: 1 });
      await click('[data-tab="runs"]');
      await wait('.run-center[aria-busy="false"] .run-card');
      assert.equal(await evaluate('document.querySelectorAll(".run-card").length'), 2);
      assert.equal(await evaluate(query('.run-toolbar .danger') + '.hidden'), true);
      await fill('.run-toolbar cu-picker', 'orders');
      await wait('.run-center[aria-busy="false"] .run-card');
      assert.equal(await evaluate('document.querySelectorAll(".run-card").length'), 1);
      const content = await evaluate(query('.run-center') + '.innerText');
      for (const word of [strings.runTimelineTitle, strings.tool_evidence_bundle, strings.runRecovery, strings.runState_fresh_sync,
        strings.runCheckpoint, 'orders-01', '52']) assert.ok(content.includes(word), content);
      assert.doesNotMatch(content, /private-token|reports|snapshot/);
      await click('.run-toolbar cu-button:not(.danger)');
      await until(query('.run-center .run-toolbar + div') + '.textContent.includes("Edge")');
      await click('.run-trace cu-button');
      await wait('.run-trace[open]');
      if (process.env.WCU_UI_SCREENSHOTS) await page.screenshot(path.join(process.env.WCU_UI_SCREENSHOTS, locale + '-runs.png'));
      run.finishStep({ stepId: second.stepId, effectState: 'verified_applied', data: { evidence: { name: 'orders-02', rows: 97, complete: true } } });
      await until(query('.run-center') + '.innerText.includes("orders-02")');
      await click('.run-info cu-button');
      await wait('.run-preview td');
      assert.equal(await evaluate(query('.run-preview td') + '.textContent'), '<b>untrusted</b>');
      assert.equal(await evaluate(query('.run-preview b')), null);
      await click('.run-info cu-button');
      assert.equal(await evaluate(query('.run-preview td')), null);
      await wait('.run-trace[open]');
      connectionId = 'different-runtime';
      await click('.run-toolbar .danger');
      await wait('.run-center .library-status.err');
      assert.deepEqual(calls, []);
      connectionId = 'runtime';
      await click('.run-toolbar .danger');
      await wait('cu-dialog[open]');
      assert.match(await evaluate(query('cu-dialog[open]') + '.innerText'), /fixture/);
      await click('cu-dialog[open] cu-button:first-child');
      assert.deepEqual(calls, []);
      await click('.run-toolbar .danger');
      await click('cu-dialog[open] cu-button.danger');
      await wait('.run-center .library-status.ok');
      assert.deepEqual(calls, [{ op: 'stop', instanceId: 'fixture', browserSession: 'orders' }]);
      await page.cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, mobile: true, deviceScaleFactor: 1 });
      assert.ok(await evaluate('document.documentElement.scrollWidth <= window.innerWidth'));
      await click('[data-tab="tools"]');
      assert.equal(await evaluate(query('.run-center')), null);
      assert.deepEqual(browser.errors, []);
    } finally {
      await page?.close();
      await ui.close();
      await manager.close();
    }
  }
  console.log('management run center ok (en, zh, scoped stop, live refresh)');
} finally {
  await browser.close();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
