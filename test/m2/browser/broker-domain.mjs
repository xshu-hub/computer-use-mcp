// M2 Offline Browser Broker Domain Regression Suite
// Covers: 4 frontends sharing 1 Broker (1 MV3 listener, 1 personal CDP owner),
// kill-1-keep-3 survival, per-target FIFO, cross-target detach = 0,
// cross-workspace auth = 0, library review cross-talk = 0, download attribution
// isolation, reconnect invalidates auth/refs, target.resolveApproval + in-lock
// TOCTOU, workspace.resolve/close, applyConfig signInSites tightening +
// restartRequired, failsafe.armEscForBrowser: true wiring, WSLg separation,
// and C site-scoped sign-in projection.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  projectBrowserSignInConfig,
  shouldUseLocalWslBrowser,
} from '../../../mcp/browser-broker-domain.mjs';
import { createLocalDomainAdapter } from '../../../mcp/broker.mjs';
import { encodeBrokerFrame } from '../../../mcp/broker-protocol.mjs';
import { checkBrowserRequest, waitForBrowserEvent } from '../../../mcp/browser-target-queue.mjs';
import { nestedToFlatSettings, normalizeConfig } from '../../../mcp/settings.mjs';
import { validateDomainToolResult } from '../../../mcp/observation-budget.mjs';
import {
  connectMockMv3Extension,
  createMockCdpServer,
  createTestBrowserDomain,
  makeCtx,
  makeScope,
} from './helpers.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-m2-browser-broker-'));
const pipe = `\\\\.\\pipe\\wcu-m2-broker-test-${randomBytes(8).toString('hex')}`;
const secretFile = path.join(root, 'secret');
const secret = randomBytes(32);
await writeFile(secretFile, secret);

const fakeLocalAppData = path.join(root, 'localappdata');
const edgeProfileDir = path.join(fakeLocalAppData, 'Microsoft', 'Edge', 'User Data');
await mkdir(edgeProfileDir, { recursive: true });

// Protocol double for personal CDP browser (Edge user remote debugging)
const cdpDelays = new Map(); // targetId -> { enter, release }
const cdpDownloads = [];
const personalCdp = await createMockCdpServer({
  headless: false,
  product: 'Edge/134.0.0.0',
  initialTabs: [
    { targetId: 'user-tab-1', title: 'User App One', url: 'https://app1.example.test/home' },
    { targetId: 'user-tab-2', title: 'User App Two', url: 'https://app2.example.test/inbox' },
  ],
  async onCommand({ method, sessionId, sessions }) {
    if (method === 'Accessibility.getFullAXTree' && sessionId) {
      const tid = sessions.get(sessionId);
      const gate = cdpDelays.get(tid);
      if (gate) {
        gate.enter?.();
        await gate.release;
      }
    }
    return undefined;
  },
});
await writeFile(path.join(edgeProfileDir, 'DevToolsActivePort'), `${personalCdp.port}\n${personalCdp.wsPath}\n`);

// Arm-Esc offline hook (zero real OS keyboard hook)
const armEscLog = [];
const armEscHook = {
  async begin(opts) { armEscLog.push(['begin', opts]); },
  async end(opts) { armEscLog.push(['end', opts]); },
  async close() { armEscLog.push(['close']); },
};

const paths = {
  dataRoot: root,
  controlRoot: path.join(root, 'control'),
  logsDir: path.join(root, 'logs'),
  userTabsFile: path.join(root, 'user-tabs.json'),
  browserProfileDir: path.join(root, 'agent-browser'),
  browserDownloadsDir: path.join(root, 'downloads'),
  testCasesDir: path.join(root, 'test-cases'),
};

const domainEnv = {
  NODE_ENV: 'test',
  WCU_TEST_NO_TAKEOVER: '1',
  LOCALAPPDATA: fakeLocalAppData,
  WCU_BROWSER_APP: 'chrome',
  WCU_BROWSER_HEADLESS: '1',
  WCU_BROWSER_ATTACH_USER: '1',
  WCU_BROWSER_ATTACH_APP: 'edge',
  WCU_BROWSER_EXTENSION_PIPE: pipe,
  WCU_BROWSER_EXTENSION_SECRET_FILE: secretFile,
  WCU_USER_TABS_FILE: paths.userTabsFile,
  WCU_BROWSER_PROFILE: paths.browserProfileDir,
  WCU_BROWSER_DOWNLOADS: paths.browserDownloadsDir,
  WCU_TEST_CASE_DIR: paths.testCasesDir,
};

let ext1 = null;
let ext2 = null;
const { handler, adapter, services, stopBus } = await createTestBrowserDomain({
  config: {
    browser: {
      enabled: true,
      attachUser: true,
      attachApp: 'edge',
      signIn: true,
      signInMode: 'allowlist',
      signInMatch: 'subdomains',
      signInSites: ['alpha.example.test', 'beta.example.test'],
    },
    failsafe: { armEscForBrowser: false },
  },
  env: domainEnv,
  paths,
  armEscHook,
});

const CAPS = { computerUse: true, browser: true };
const emptyGrants = (extra = {}) => ({
  launches: [], fileUrls: [], connectTargets: [], userTabs: [],
  uploads: [], workflows: [], workflowActions: [], guardedActions: [],
  ...extra,
});
const waitFor = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await delay(25);
  }
  throw new Error('Timed out waiting for condition');
};

try {
  // Ensure the single MV3 extension listener started on the pipe.
  await handler.lane.extensionReady;

  // A running broker must invalidate its first lookup even before a browser
  // has been launched, including a previously configured custom executable.
  const original = services.config.current().config;
  const selectApp = async (app, exe = '') => {
    const result = await adapter.applyConfig({ ...original, browser: { ...original.browser, app, path: exe } });
    assert.deepEqual(result.restartRequired, []);
  };
  await selectApp('chrome');
  assert.equal(await handler.lane.resolveApp(), 'chrome');
  await selectApp('custom', path.join(root, 'portable.exe'));
  assert.equal(handler.lane.agentExecutable().key, 'custom');
  await selectApp('edge');
  assert.equal(await handler.lane.resolveApp(), 'edge');
  assert.equal(handler.lane.env.WCU_BROWSER_EXE, undefined);
  await adapter.applyConfig(original);

  // Four work tabs and a title whose clipping boundary crosses a surrogate pair.
  const longTitle = 'x'.repeat(118) + '\u{1f310} end';
  ext1 = connectMockMv3Extension({
    pipe,
    secret,
    profile: 'shared-chrome-profile',
    product: 'Chrome/134.0.0.0',
    initialTabs: [
      { targetId: 'ext-tab-1', title: 'Ext Tab 1', url: 'https://one.example.test/' },
      { targetId: 'ext-tab-2', title: 'Ext Tab 2', url: 'https://two.example.test/' },
      { targetId: 'ext-tab-3', title: 'Ext Tab 3', url: 'https://three.example.test/' },
      { targetId: 'ext-tab-4', title: 'Ext Tab 4', url: 'https://four.example.test/' },
      { targetId: 'ext-tab-long', title: longTitle, url: 'https://long.example.test/' },
    ],
  });
  await ext1.connected;

  // 4 distinct frontends sharing the single Broker domain.
  const f1 = makeScope('conn-f1', null);
  const f2 = makeScope('conn-f2', null);
  const f3 = makeScope('conn-f3', null);
  const f4 = makeScope('conn-f4', 'named-w4');

  const d1 = await waitFor(async () => {
    const listed = await adapter.request('browser', 'discovery.list', { sessionCapabilities: CAPS }, makeCtx(f1));
    return listed.tabs.length >= 4 ? listed : null;
  });

  // Connect personal user CDP once via f1 (shared single personal CDP owner across all 4 frontends).
  assert.equal(d1.candidates.length, 1);
  const connectTarget = d1.candidates[0].connect;
  // Verify browserNativeConsent is rejected on non-connect calls.
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: d1.tabs[0].id },
      grants: null,
      sessionCapabilities: CAPS,
      browserNativeConsent: true,
    }, makeCtx(f1)),
    /WCU_POLICY_DENIED/,
    'browserNativeConsent must be rejected on non-connect actions',
  );
  // Verify forbidden internal args are rejected.
  for (const forbidden of ['_wcuApproval', '_wcuTraceScope', 'browserSession']) {
    await assert.rejects(
      adapter.request('browser', 'tool.call', {
        name: 'snapshot',
        arguments: { browserTab: d1.tabs[0].id, [forbidden]: 'tamper' },
        grants: null,
        sessionCapabilities: CAPS,
      }, makeCtx(f1)),
      /WCU_POLICY_DENIED/,
      `Internal argument ${forbidden} must be rejected`,
    );
  }

  // Connect personal CDP via connect handle (bypassing netstat by injecting direct connect in mock lane).
  const userBrowser = await handler.lane.connect({
    key: d1.browserLane.browsers.find(b => b.source === 'user')?.id ?? 'buser0001',
    url: personalCdp.wsUrl,
    name: 'edge (user)',
    source: 'user',
    app: 'edge',
  }, 5000);
  await handler.lane.pages(userBrowser);

  // Verify 1 MV3 listener + 1 personal CDP owner in health & snapshot!
  const health1 = await adapter.request('browser', 'health', {}, makeCtx(f1));
  assert.equal(health1.mv3ListenerCount, 1, 'Exactly 1 MV3 listener in shared Broker');
  assert.equal(health1.personalCdpOwnerCount, 1, 'Exactly 1 personal CDP owner in shared Broker');
  assert.equal(health1.armEscForBrowser, false);
  assert.equal(personalCdp.connectionCount, 1, 'Single physical WebSocket connection to personal CDP');

  // All 4 frontends discover their own scoped tab aliases.
  const [list1, list2, list3, list4] = await Promise.all(
    [f1, f2, f3, f4].map(scope => adapter.request('browser', 'discovery.list', { sessionCapabilities: CAPS }, makeCtx(scope))),
  );
  // The direct adapter accepts JS objects. Exercise the actual wire encoder too.
  for (const list of [list1, list2, list3, list4]) {
    const extension = list.browserLane.browsers.find(browser => browser.source === 'extension');
    assert.equal(Object.hasOwn(extension, 'processId'), false, 'an extension supplies no OS pid');
    assert.equal(extension.tabs.find(t => t.url === 'https://long.example.test/').title, 'x'.repeat(118) + '\u2026');
    assert.doesNotThrow(() => encodeBrokerFrame({ type: 'result', value: list }));
  }
  const findTab = (list, title) => list.tabs.find(t => t.title === title);
  const f1Ext1 = findTab(list1, 'Ext Tab 1');
  const f2Ext2 = findTab(list2, 'Ext Tab 2');
  const f3Ext3 = findTab(list3, 'Ext Tab 3');
  const f4Ext4 = findTab(list4, 'Ext Tab 4');
  assert.ok(f1Ext1 && f2Ext2 && f3Ext3 && f4Ext4);
  assert.notEqual(f1Ext1.id, findTab(list2, 'Ext Tab 1').id, 'Each frontend receives distinct opaque tab aliases');
  const owner = scope => adapter.request('browser', 'workspace.forReference', { browserTab: f4Ext4.id }, makeCtx(scope));
  const omitted = { ...f4, browserSession: null };
  assert.deepEqual(await owner(omitted), { browserSession: 'named-w4' });
  assert.deepEqual(await owner(f2), { browserSession: null });
  assert.deepEqual(await owner({ ...omitted, principal: 'different-principal' }), { browserSession: null });

  // 1. Cross-workspace / cross-frontend approval isolation = 0!
  const f1User1 = findTab(list1, 'User App One');
  const f2User1 = findTab(list2, 'User App One');
  const f4User1 = findTab(list4, 'User App One');
  assert.ok(f1User1 && f2User1 && f4User1);

  // Unapproved access by f1 fails with WCU_APPROVAL_REQUIRED.
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f1User1.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f1)),
    /WCU_APPROVAL_REQUIRED/,
  );

  // Approve f1 for User App One -> succeeds and returns valid MCP ToolResult!
  const snapF1 = await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f1User1.id },
    grants: emptyGrants({ userTabs: [f1User1.id] }),
    sessionCapabilities: CAPS,
  }, makeCtx(f1));
  validateDomainToolResult(snapF1);
  assert.match(snapF1.content[1].text, /CDP Button User App One/);

  // f2 (different frontend, ALSO default workspace!) MUST NOT inherit f1's approval!
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f2User1.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f2)),
    /WCU_APPROVAL_REQUIRED/,
    'Cross-frontend authorization leak: f2 must NOT inherit f1 approval on shared user tab',
  );
  // f4 (named workspace) trying f1's tab ref fails with BROWSER_TAB_NOT_FOUND!
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f1User1.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f4)),
    /BROWSER_TAB_NOT_FOUND/,
  );

  // Origin change on User App One invalidates f1's previous approval!
  personalCdp.navigateWithinDocument('user-tab-1', 'https://other-origin.example.test/changed');
  await delay(30);
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f1User1.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f1)),
    /WCU_APPROVAL_REQUIRED/,
    'Origin navigation must invalidate previous tab approval',
  );

  // 2. target.resolveApproval + TOCTOU re-verification (pre-lock AND in-lock!)
  const approval1 = await adapter.request('browser', 'target.resolveApproval', {
    name: 'batch',
    arguments: {
      browserTab: f1User1.id,
      steps: [
        { action: 'snapshot', arguments: { browserTab: f1User1.id } },
        { action: 'snapshot', arguments: { browserTab: findTab(list1, 'User App Two').id } },
      ],
    },
    sessionCapabilities: CAPS,
  }, makeCtx(f1));
  assert.ok(approval1?.targetRef);
  assert.ok(approval1.targetFingerprint);
  assert.ok(approval1.policyTabs[f1User1.id], 'policyTabs covers top-level tab');
  assert.ok(approval1.policyTabs[findTab(list1, 'User App Two').id], 'policyTabs covers batch sub-step tab');
  assert.equal(approval1.policyTabs[f1User1.id].approved, false, 'Post-origin-change tab is unapproved');
  assert.equal(Number.isInteger(approval1.targetRef.documentVersion), true);

  // Mutate documentVersion after approval resolution -> tool.call with stale targetRef rejects!
  personalCdp.navigateWithinDocument('user-tab-1', 'https://other-origin.example.test/v2');
  await delay(30);
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f1User1.id },
      targetRef: approval1.targetRef,
      grants: emptyGrants({ userTabs: [f1User1.id] }),
      sessionCapabilities: CAPS,
    }, makeCtx(f1)),
    /WORKFLOW_DOCUMENT_CHANGED/,
    'Stale targetRef documentVersion must fail closed before dispatch',
  );

  // 3. Per-physical-target FIFO (same target serializes; different targets overlap!)
  const f2User2 = findTab(list2, 'User App Two');
  const f3User2 = findTab(list3, 'User App Two');
  // Approve f2 and f3 for User App Two first.
  await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f2User2.id },
    grants: emptyGrants({ userTabs: [f2User2.id] }),
    sessionCapabilities: CAPS,
  }, makeCtx(f2));
  await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f3User2.id },
    grants: emptyGrants({ userTabs: [f3User2.id] }),
    sessionCapabilities: CAPS,
  }, makeCtx(f3));

  const order = [];
  const gate1 = Promise.withResolvers();
  const entered1 = Promise.withResolvers();
  let calls = 0;
  cdpDelays.set('user-tab-2', {
    enter: () => {
      calls++;
      order.push(`enter-${calls}`);
      if (calls === 1) entered1.resolve();
    },
    release: gate1.promise,
  });
  const reqA = adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f2User2.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f2)).then(() => order.push('done-1'));
  await entered1.promise;
  // While user-tab-2 is held by f2, f3 queues on SAME physical target (FIFO),
  // while f4 operates on a DIFFERENT physical target (ext-tab-4) concurrently!
  const reqB = adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f3User2.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f3)).then(() => order.push('done-2'));
  const otherTargetDone = await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f4Ext4.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f4));
  validateDomainToolResult(otherTargetDone);
  assert.deepEqual(order, ['enter-1'], 'Second call on same physical target waits in FIFO while other target completes');
  cdpDelays.delete('user-tab-2');
  gate1.resolve();
  await Promise.all([reqA, reqB]);
  assert.deepEqual(order, ['enter-1', 'done-1', 'done-2'], 'FIFO ordering preserved on same physical target');

  // File delivery must use isolated, asynchronously written PNGs across frontends.
  const images = await Promise.all([[f2, f2User2], [f3, f3User2]].map(async ([scope, tab]) => {
    const reply = await adapter.request('browser', 'tool.call', {
      name: 'screenshot', arguments: { browserTab: tab.id },
      imageMode: 'file', grants: null, sessionCapabilities: CAPS,
    }, makeCtx(scope));
    validateDomainToolResult(reply);
    assert.ok(!reply.content.some(block => block.type === 'image'));
    const { screenshot } = JSON.parse(reply.content[0].text);
    assert.equal(screenshot.delivery, 'file');
    assert.equal(path.dirname(screenshot.path), path.join(paths.logsDir, 'screenshots'));
    assert.match(path.basename(screenshot.path), /^[a-f0-9-]{36}\.png$/);
    const bytes = await readFile(screenshot.path);
    assert.equal(bytes.length, screenshot.bytes);
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [screenshot.width, screenshot.height]);
    return screenshot.path;
  }));
  assert.notEqual(images[0], images[1]);

  // 4. Library review cross-talk = 0 (C-108)
  const extBrowserF1 = list1.browserLane.browsers.find(b => b.source === 'extension');
  const extBrowserF2 = list2.browserLane.browsers.find(b => b.source === 'extension');
  const libStart = await adapter.request('browser', 'tool.call', {
    name: 'set_value',
    arguments: { elementId: `${extBrowserF1.id}:library-bookmarks`, value: 'quarterly report' },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f1));
  const libReqId = JSON.parse(libStart.content[0].text).requestId;
  assert.ok(libReqId);
  // f2 attempts to steal f1's library result -> MUST get status 'expired', zero leak!
  const stolen = await adapter.request('browser', 'tool.call', {
    name: 'set_value',
    arguments: { elementId: `${extBrowserF2.id}:library-result`, value: libReqId },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f2));
  const stolenMeta = JSON.parse(stolen.content[0].text);
  assert.equal(stolenMeta.status, 'expired', 'Cross-frontend library poll must return expired');
  assert.equal(stolen.content.length, 1, 'No library results leaked to f2');
  // f1 collects its own result -> succeeds!
  const collected = await adapter.request('browser', 'tool.call', {
    name: 'set_value',
    arguments: { elementId: `${extBrowserF1.id}:library-result`, value: libReqId },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f1));
  assert.equal(JSON.parse(collected.content[0].text).status, 'ready');
  assert.match(collected.content[1].text, /quarterly report/);

  // 5. Shared-tab download attribution isolation (C-107)
  const ws2 = handler.lane.workspaces.workspace(f2, true);
  const ws3 = handler.lane.workspaces.workspace(f3, true);
  const physUserTab2 = handler.lane.workspaces.lookup(f2User2.id, ws2, false);
  physUserTab2.operationWorkspace = ws2;
  personalCdp.emitDownload('user-tab-2', { guid: 'dl-f2', suggestedFilename: 'f2-invoice.pdf', url: 'https://app2.example.test/f2.pdf', finalPath: 'C:\\dl\\f2-invoice.pdf' });
  await delay(20);
  physUserTab2.operationWorkspace = ws3;
  personalCdp.emitDownload('user-tab-2', { guid: 'dl-f3', suggestedFilename: 'f3-budget.pdf', url: 'https://app2.example.test/f3.pdf', finalPath: 'C:\\dl\\f3-budget.pdf' });
  await delay(20);
  const f2SnapDl = await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f2User2.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f2));
  const f3SnapDl = await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f3User2.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f3));
  assert.deepEqual(JSON.parse(f2SnapDl.content[0].text).downloads.map(d => d.name), ['f2-invoice.pdf'], 'f2 sees ONLY its own download');
  assert.deepEqual(JSON.parse(f3SnapDl.content[0].text).downloads.map(d => d.name), ['f3-budget.pdf'], 'f3 sees ONLY its own download');

  // 6. Kill-1-keep-3 survival & cross-target detach = 0!
  // Hold series active so tabs stay attached while f1, f2, f3, f4 work on their own MV3 tabs.
  handler.lane.seriesActive = () => true;
  await Promise.all([
    adapter.request('browser', 'tool.call', { name: 'snapshot', arguments: { browserTab: f1Ext1.id }, grants: null, sessionCapabilities: CAPS }, makeCtx(f1)),
    adapter.request('browser', 'tool.call', { name: 'snapshot', arguments: { browserTab: f2Ext2.id }, grants: null, sessionCapabilities: CAPS }, makeCtx(f2)),
    adapter.request('browser', 'tool.call', { name: 'snapshot', arguments: { browserTab: f3Ext3.id }, grants: null, sessionCapabilities: CAPS }, makeCtx(f3)),
    adapter.request('browser', 'tool.call', { name: 'snapshot', arguments: { browserTab: f4Ext4.id }, grants: null, sessionCapabilities: CAPS }, makeCtx(f4)),
  ]);
  const detachedBefore = ext1.detached.length;
  // Kill frontend f1!
  await adapter.closeScope(f1, 'disconnect');
  const newDetaches = ext1.detached.slice(detachedBefore);
  const crossTargetDetaches = newDetaches.filter(d => d.targetId !== 'ext-tab-1');
  assert.equal(crossTargetDetaches.length, 0, 'Killing f1 must cause ZERO cross-target detaches on ext-tab-2/3/4');

  // Surviving frontends f2, f3, f4 continue working seamlessly on their tabs!
  for (const [scope, tab] of [[f2, f2Ext2], [f3, f3Ext3], [f4, f4Ext4]]) {
    const res = await adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: tab.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(scope));
    validateDomainToolResult(res);
  }
  handler.lane.seriesActive = () => false;

  // 7. failsafe.armEscForBrowser: true wiring + applyConfig hot tightening!
  assert.equal(armEscLog.length, 0, 'armEscForBrowser=false must never arm Esc');
  const hotApply = await adapter.applyConfig({
    browser: {
      enabled: true,
      attachUser: true,
      attachApp: 'edge',
      signIn: true,
      signInMode: 'allowlist',
      signInMatch: 'exact',
      signInSites: ['alpha.example.test'],
    },
    failsafe: { armEscForBrowser: true },
  });
  assert.deepEqual(hotApply.restartRequired, [], 'Tightening signInSites & toggling armEscForBrowser needs no restart');
  const healthAfterApply = await adapter.request('browser', 'health', {}, makeCtx(f2));
  assert.equal(healthAfterApply.armEscForBrowser, true);
  assert.deepEqual(healthAfterApply.signInPolicy, { enabled: true, mode: 'allowlist', match: 'exact', isolation: 'isolated', sites: ['alpha.example.test'] });

  // Tool call with armEscForBrowser=true arms & disarms Esc cleanly (even on error!).
  await adapter.request('browser', 'tool.call', {
    name: 'snapshot',
    arguments: { browserTab: f2Ext2.id },
    grants: null,
    sessionCapabilities: CAPS,
  }, makeCtx(f2));
  assert.deepEqual(armEscLog.map(e => e[0]), ['begin', 'end']);
  assert.deepEqual(armEscLog[0][1], { quiet: true, armEsc: true });
  assert.equal(adapter.snapshot().armEscActive, false);

  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: 'tnonexistent0000' },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f2)),
    /BROWSER_TAB_NOT_FOUND/,
  );
  assert.deepEqual(armEscLog.map(e => e[0]), ['begin', 'end', 'begin', 'end'], 'armEsc end() runs even when tool throws');
  assert.equal(adapter.snapshot().armEscActive, false);

  // 8. workspace.resolve / workspace.close (Design Y semantics)
  const ghost = await adapter.request('browser', 'workspace.resolve', { browserSession: 'never-opened' }, makeCtx(f2));
  assert.ok(ghost.workspaceId && ghost.workspaceGeneration);
  await assert.rejects(
    adapter.request('browser', 'workspace.close', { workspaceId: ghost.workspaceId }, makeCtx(f2)),
    /BROWSER_SESSION_NOT_FOUND/,
    'Closing unmaterialized workspace must return BROWSER_SESSION_NOT_FOUND',
  );
  const defHandle = await adapter.request('browser', 'workspace.resolve', { browserSession: 'default' }, makeCtx(f2));
  await assert.rejects(
    adapter.request('browser', 'workspace.close', { workspaceId: defHandle.workspaceId }, makeCtx(f2)),
    /INVALID_ARGUMENTS/,
    'Default workspace cannot be closed',
  );
  // Materialized named workspace f4 can be closed by f4, NOT by f2!
  const f4Handle = await adapter.request('browser', 'workspace.resolve', { browserSession: 'named-w4' }, makeCtx(f4));
  await assert.rejects(
    adapter.request('browser', 'workspace.close', { workspaceId: f4Handle.workspaceId }, makeCtx(f2)),
    /BROWSER_SESSION_NOT_FOUND/,
    'Another connection cannot close f4 workspace',
  );
  assert.deepEqual(await adapter.request('browser', 'workspace.close', { workspaceId: f4Handle.workspaceId }, makeCtx(f4)), { closed: true });
  assert.deepEqual(await owner(omitted), { browserSession: null });

  // 9. Reconnect restores ONLY listening/discovery; old approvals & refs are invalidated!
  const beforeGen = userBrowser.connectionGeneration;
  ext1.close();
  personalCdp.dropConnections();
  await waitFor(() => userBrowser.status === 'failed');

  // Reconnect both MV3 extension and personal CDP!
  ext2 = connectMockMv3Extension({
    pipe,
    secret,
    profile: 'shared-chrome-profile',
    product: 'Chrome/134.0.0.0',
    initialTabs: [{ targetId: 'ext-tab-2', title: 'Ext Tab 2', url: 'https://two.example.test/' }],
  });
  await ext2.connected;
  const userBrowser2 = await handler.lane.connect({
    key: userBrowser.key,
    url: personalCdp.wsUrl,
    name: 'edge (user)',
    source: 'user',
    app: 'edge',
  }, 5000);
  await handler.lane.pages(userBrowser2);
  assert.ok(userBrowser2.connectionGeneration > beforeGen, 'Reconnect increments connectionGeneration');

  // Old refs from before reconnect MUST fail!
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f2User2.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f2)),
    /BROWSER_TAB_NOT_FOUND/,
    'Old tab refs are invalidated across reconnect',
  );
  // Newly discovered tab on reconnected personal CDP MUST require fresh approval!
  const list2After = await waitFor(async () => {
    const l = await adapter.request('browser', 'discovery.list', { sessionCapabilities: CAPS }, makeCtx(f2));
    return l.tabs.some(t => t.title === 'User App Two') && l.tabs.some(t => t.title === 'Ext Tab 2') ? l : null;
  });
  const f2User2Fresh = findTab(list2After, 'User App Two');
  await assert.rejects(
    adapter.request('browser', 'tool.call', {
      name: 'snapshot',
      arguments: { browserTab: f2User2Fresh.id },
      grants: null,
      sessionCapabilities: CAPS,
    }, makeCtx(f2)),
    /WCU_APPROVAL_REQUIRED/,
    'Reconnect must NOT restore previous tab approvals',
  );

  // 10. C site-scoped sign-in projection & WSLg local browser boundary checks
  const proj = projectBrowserSignInConfig(
    {
      config: { browser: { enabled: true, signIn: true, signInMode: 'allowlist', signInMatch: 'exact', signInSites: ['GitHub.com', 'co.uk', 'docs.example.test'] } },
      settings: { browserSignInSites: ['ignored.example.test'] },
    },
    {},
  );
  assert.deepEqual(proj.policy, { enabled: true, mode: 'allowlist', match: 'exact', isolation: 'isolated', sites: ['github.com', 'docs.example.test'] });
  assert.equal(proj.env.WCU_BROWSER_SIGNIN_ISOLATION, 'isolated');
  const shared = projectBrowserSignInConfig({ config: proj.config }, { WCU_BROWSER_SIGNIN_ISOLATION: 'shared' });
  assert.equal(shared.config.browser.signInIsolation, 'shared');
  assert.equal(shared.policy.isolation, 'shared');
  assert.notEqual(shared.policyKey, proj.policyKey);
  assert.deepEqual(proj.config.browser.signInSites, ['github.com', 'docs.example.test']);
  assert.equal(proj.env.WCU_BROWSER_SIGNIN_SITES, JSON.stringify(['github.com', 'docs.example.test']));
  assert.equal(Object.keys(proj.env).some(k => /SECRET|PIPE|TOKEN|PROFILE/i.test(k)), false, 'Projection leaks zero host secrets/paths');

  // WSLg boundary check (synthetic platform/wsl DI)
  assert.equal(shouldUseLocalWslBrowser({ browser: { enabled: true } }, {}, { wsl: false }).local, false);
  assert.equal(shouldUseLocalWslBrowser({ browser: { enabled: false } }, {}, { wsl: true }).local, false);
  assert.equal(shouldUseLocalWslBrowser({ browser: { enabled: true, app: 'firefox' } }, {}, { wsl: true }).local, true);
  assert.equal(shouldUseLocalWslBrowser({ browser: { enabled: true, cdpUrl: 'ws://127.0.0.1:9222/devtools/browser/x' } }, {}, { wsl: true }).local, false);

  // 11. Close remaining scopes -> retainedResources drops to 0!
  await adapter.closeScope(f2, 'session-close');
  await adapter.closeScope(f3, 'session-close');
  await adapter.closeScope(f4, 'session-close');
  assert.equal(adapter.snapshot().retainedResources, 0, 'All retainedResources cleaned after scopes close');

  // 12. Popup Stop interrupts the active call immediately, before the shared
  // ledger responds. Only an extension can publish a stop for the whole turn.
  const stopScope = makeScope('stop-connection', 'test-stop');
  const stopContext = makeCtx(stopScope);
  const published = [];
  const publishGate = Promise.withResolvers();
  const started = Promise.withResolvers();
  services.stopLedger = {
    async publish(source) {
      published.push(source);
      await publishGate.promise;
      return stopBus.trip();
    },
  };
  const pendingWait = handler.lane.workspaces.run(stopContext, async () => {
    const ctx = handler.lane.workspaces.request();
    started.resolve(ctx);
    await waitForBrowserEvent(5000, ctx);
  });
  const activeRequest = await started.promise;
  const popupStop = { method: 'WCU.userStopped', params: { reason: 'popup' } };
  handler.lane.onEvent({ source: 'agent' }, popupStop);
  assert.deepEqual(published, []);
  assert.equal(activeRequest.signal.aborted, false);
  handler.lane.onEvent({ source: 'extension' }, popupStop);
  await assert.rejects(pendingWait, { code: 'COMPUTER_USE_STOPPED_BY_USER', message: /^COMPUTER_USE_STOPPED_BY_USER:/ });
  assert.deepEqual(published, ['browser-stop']);
  assert.equal(stopBus.snapshot().latched, false);
  publishGate.resolve();
  await publishGate.promise;
  await assert.rejects(stopBus.check(stopContext.stopGeneration), /COMPUTER_USE_STOPPED_BY_USER/);
  stopBus.resume();
  await stopBus.check(stopBus.snapshot().stopGeneration);
  await adapter.closeScope(stopScope, 'session-close');

  // Cancellation and user stop have distinct public errors. Never forward an
  // arbitrary error from the caller's AbortController.
  for (const code of ['COMPUTER_USE_STOPPED_BY_USER', 'COMPUTER_USE_CANCELLED']) {
    const reason = Object.assign(new Error('private caller detail'), { code });
    assert.throws(() => checkBrowserRequest({ signal: AbortSignal.abort(reason) }),
      err => err.code === code && !err.message.includes(reason.message));
  }

  // 13. Real mcp/broker.mjs createLocalDomainAdapter dynamic-import integration check (zero native desktop spawn)
  const localCfg = normalizeConfig({ computerUseEnabled: false, browser: { enabled: true, attachUser: false } });
  const localAdapter = await createLocalDomainAdapter({
    identity: { platform: 'posix', uid: 1000, pidNs: 'test-ns', identityKey: 'broker-local-test' },
    startup: {
      config: localCfg,
      settings: nestedToFlatSettings(localCfg),
      workMode: 'quiet',
      env: { NODE_ENV: 'test', WCU_TEST_NO_TAKEOVER: '1', WCU_BROWSER_EXTENSION_PIPE: '', WCU_BROWSER_ATTACH_USER: '0' },
      paths,
      explicitSharedKeys: [],
    },
    transportInfo: { transport: 'stdio-legacy', principal: 'local-user:broker-local-test', connectionId: 'local-conn-1' },
  });
  try {
    const localScope = makeScope('local-conn-1', null, 'local-user:broker-local-test');
    const localHealth = await localAdapter.request('browser', 'health', {}, makeCtx(localScope));
    assert.equal(localHealth.enabled, true);
    assert.equal(localHealth.extensionIdentity.hostName, 'com.wcu.computer_use');
    const localWs = await localAdapter.request('browser', 'workspace.resolve', { browserSession: 'smoke-ws', create: true }, makeCtx(localScope));
    assert.ok(localWs.workspaceId);
    assert.deepEqual(await localAdapter.request('browser', 'workspace.close', { workspaceId: localWs.workspaceId }, makeCtx(localScope)), { closed: true });
    const localDiag = await localAdapter.diagnostics();
    assert.deepEqual(localDiag.domains.browser, { available: true });
  } finally {
    await localAdapter.close();
  }

  console.log(JSON.stringify({
    passed: true,
    mv3ListenerCount: 1,
    personalCdpOwnerCount: 1,
    kill1Keep3: true,
    crossTargetDetach: 0,
    crossWorkspaceAuthLeak: 0,
    libraryReviewCrossTalk: 0,
    downloadAttributionIsolated: true,
    reconnectInvalidatedAuth: true,
    toctouApproval: true,
    armEscForBrowser: true,
    signInProjection: true,
    wslBoundary: true,
    brokerDynamicImport: true,
    popupStopPropagation: true,
  }));
} finally {
  ext1?.close();
  ext2?.close();
  await adapter.close();
  await personalCdp.close();
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
}
