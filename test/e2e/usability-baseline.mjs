import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanupIsolation, prepareIsolation } from '../isolation-fixture.mjs';
import { computeLatencyStats } from './concurrency-harness.mjs';

const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-usability-baseline-'));
const repo = fileURLToPath(new URL('../..', import.meta.url));
const tasks = [
  ['form', ['test/batch-browser.mjs']],
  ['orders', ['test/e2e/browser-business.mjs', ...(process.platform === 'win32' ? ['--broker'] : [])]],
  ['table-targeting', ['test/batch-page-targets.mjs']],
  ['takeover', ['test/takeover-turn.mjs']],
  ['recovery', ['test/browser-crash-recovery.mjs']],
];

function verdict(name, code, stdout, stderr) {
  const text = `${stdout}\n${stderr}`.trim();
  const json = stdout.trim().split(/\r?\n/).reverse().map(line => {
    try { return JSON.parse(line); } catch { return null; }
  }).find(obj => obj && typeof obj === 'object');
  const missingBrowser = /BROWSER_LANE_UNAVAILABLE: [^\n]*(neither was found|none was found)/.test(text);
  if (code === 77 || missingBrowser || (code === 0 && (/^SKIP\b/im.test(text) || json?.skipped || json?.status === 'SKIP'))) {
    return { status: 'SKIP', reason: json?.skipped || json?.results?.[0]?.reason || text.slice(-300) };
  }
  if (code === 0) {
    if (name === 'takeover' && stdout.trim() === 'Desktop indicator turn lifetime passed') return { status: 'PASS' };
    if (json?.passed === true) {
      if (name === 'orders') {
        const business = json.results?.[0]?.samples?.[0];
        if (business?.proof?.receiptVerified !== true || business.proof.submissions !== 1) return { status: 'FAIL', reason: 'Missing unique receipt' };
        return { status: 'PASS', business };
      }
      if (name === 'form') {
        if (!json.reports?.some(row => row.finalState === 'FORM:Fixture:Taipei:test:true')) return { status: 'FAIL', reason: 'Missing form proof' };
        return { status: 'PASS', benchmarks: json.reports };
      }
      return { status: 'PASS' };
    }
  }
  return { status: 'FAIL', reason: text.slice(-1200) || 'Missing completion marker' };
}

function run(name, args, env) {
  return new Promise(resolve => {
    const started = performance.now();
    const child = spawn(process.execPath, args, { cwd: repo, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => resolve({ name, status: 'FAIL', reason: error.message, durationMs: Math.round(performance.now() - started) }));
    child.once('close', (code, signal) => resolve({
      name,
      ...verdict(name, code, stdout, stderr),
      code,
      signal,
      durationMs: Math.round(performance.now() - started),
    }));
  });
}

const results = [];
const chromiumInstalled = ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
  .some(rel => [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].some(base => base && existsSync(path.join(base, rel))));
try {
  for (const [name, args] of tasks) {
    if (name === 'recovery' && !chromiumInstalled) {
      results.push({ name, status: 'SKIP', reason: 'Crash fixture requires Windows Chrome or Edge' });
      continue;
    }
    const taskRoot = await mkdtemp(path.join(root, `${name}-`));
    const base = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WCU_|WINDOWS_CU_)/i.test(key)));
    const env = await prepareIsolation(taskRoot, base, { task: name });
    Object.assign(env, {
      TEMP: taskRoot, TMP: taskRoot, TMPDIR: taskRoot,
      WCU_RUN_DOMAIN_METADATA: '1',
      WCU_TEST_OUTPUT: taskRoot,
      WCU_BROWSER_ATTACH_USER: '0',
      WCU_BROWSER_SIGNIN: '0',
    });
    const result = await run(name, args, env);
    // Preserve a small, redacted residue report in the JSON result. Cleanup only
    // removes approval/Broker records proven to belong to dead processes.
    const { residual, approvalLocks, brokers } = await cleanupIsolation(taskRoot, env);
    result.isolation = { residual, approvalLocks: approvalLocks.length, brokers: brokers.length };
    if (residual) Object.assign(result, { status: 'FAIL', reason: 'Isolation residue' });
    results.push(result);
  }
} finally {
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
const counts = Object.fromEntries(['PASS', 'FAIL', 'SKIP'].map(status => [status, results.filter(row => row.status === status).length]));
const status = counts.FAIL ? 'FAIL' : counts.SKIP ? 'SKIP' : 'PASS';
const taskLatency = computeLatencyStats(results.filter(item => item.status === 'PASS').map(item => item.durationMs));
console.log(JSON.stringify({ schemaVersion: 2, status, passed: status === 'PASS', counts, taskLatency, results }, null, 2));
process.exitCode = counts.FAIL ? 1 : counts.SKIP ? 77 : 0;
