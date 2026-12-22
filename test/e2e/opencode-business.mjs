// Opt-in. The default sends only synthetic fixture data to the named model.
// --scripted runs the real CLI offline with a deterministic tool-calling peer.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { browserFixture } from '../browser-fixture.mjs';
import { browserOptions, ordersSite, serverEntry } from './business-fixture.mjs';
import { scriptedProvider } from './opencode-scripted-provider.mjs';
import { withSite } from '../m4/fixture-site.mjs';

const fanout = process.argv.includes('--fanout');
const scripted = fanout || process.argv.includes('--scripted');
const model = scripted ? 'fixture/orders' : process.env.WCU_OPENCODE_MODEL || 'opencode/deepseek-v4.1-flash-free';
const binary = process.env.WCU_OPENCODE_EXE || (process.platform !== 'win32' ? 'opencode' :
  process.env.PATH.split(path.delimiter).flatMap(root => [path.join(root, 'opencode.exe'),
    path.join(root, 'node_modules/@opencode/cli/bin/opencode.exe')]).find(file => existsSync(file)));
const started = performance.now();
const report = { model, scripted, passed: false, status: 'FAIL' };
async function run(root, site, fixture, provider) {
  if (!binary) throw Object.assign(new Error('OpenCode executable not found'), { code: 'ENOENT' });
  const permission = { '*': 'deny', 'cu_*': 'allow', 'cu.*': 'allow' };
  const config = {
    permission, share: 'disabled',
    mcp: { cu: { type: 'local', command: [process.execPath, serverEntry], enabled: true, timeout: 30000,
      environment: Object.fromEntries(Object.entries(fixture.env).filter(([key]) => /^(WCU_|USERPROFILE$|LOCALAPPDATA$|APPDATA$|HOMEDRIVE$|HOMEPATH$)/i.test(key))) } },
    ...(provider && { enabled_providers: ['fixture'], small_model: model, provider: provider.config }),
  };
  // Do not forward credentials, user MCP connections or custom startup scripts.
  const env = Object.fromEntries(Object.entries(fixture.env).filter(([key]) =>
    /^(?:WCU_.*|NODE_ENV|PATH|PATHEXT|SystemRoot|SystemDrive|ComSpec|ProgramFiles(?:\(x86\))?|ProgramW6432|WINDIR|TMP|TEMP|LANG|LC_ALL|USERNAME|USERDOMAIN|ProgramData|ALLUSERSPROFILE|PSModulePath|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS)$/i.test(key)));
  const cwd = path.join(root, 'work');
  await mkdir(cwd);
  Object.assign(env, {
    HOME: root, USERPROFILE: root, LOCALAPPDATA: root, APPDATA: root,
    XDG_DATA_HOME: path.join(root, 'data'), XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_STATE_HOME: path.join(root, 'state'), XDG_CACHE_HOME: path.join(root, 'cache'),
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  });
  const prompt = fanout ? `Use cu browser tools for two waves of four independent workspaces on ${site.url}. Read each marker and close each tab.` :
    `Use only the cu browser MCP tools on this local synthetic test site. Open ${site.url} using set_value with elementId new-tab. Read Amount from both order pages using extract_table on each and click Next page. Fill Total amount with their sum in digits. Click Save total once. Dismiss the Saving total alert using keypress with keys ["Enter"] on that browserTab if needed. Read the receipt page and reply with just its SAVED- code. Do not use other sites or tools.`;
  const invoke = promisify(execFile);
  const opts = { cwd, env, windowsHide: true, timeout: scripted ? 45000 : 180000, maxBuffer: 4 * 1024 * 1024 };
  report.version = (await invoke(binary, ['--version'], opts)).stdout.trim();
  const command = invoke(binary, ['run', '--standalone', '--archived', '--format', 'json', '--model', model, prompt], opts);
  command.child.stdin.end(); // OpenCode also reads a piped stdin before sending the prompt.
  const { stdout, code = 0 } = await command.catch(error => {
    if (!error.stdout || error.killed) throw error;
    return error;
  });
  const events = stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  const calls = events.filter(e => e.type === 'tool_use').map(e => e.part.tool);
  report.calls = calls;
  const errors = events.filter(e => e.type === 'error');
  if (errors.length) {
    const { type, status, message } = errors[0].error;
    report.providerError = { type, status, retryAfterMs: errors[0].error.retryAfterMs };
    throw new Error(`${type} ${status || ''} ${message?.slice(0, 240) || ''}`);
  }
  const answer = events.filter(e => e.type === 'text').at(-1)?.part.text;
  assert.equal(code, 0, 'OpenCode CLI failed');
  if (fanout) {
    report.waves = provider.measurements;
    assert.equal(answer, 'WAVES_COMPLETE');
    assert.equal(calls.length, 24);
    assert.equal(report.waves.length, 2);
    for (const wave of report.waves) assert.deepEqual(wave, { tasks: 4, distinct: 4, peak: 4, timeout: false, pending: 0 });
    return;
  }
  assert.ok(answer?.includes(site.receipt), 'OpenCode did not report the live receipt');
  assert.ok(calls.every(name => /^cu[._]/.test(name)), 'Unexpected tool outside the fixture MCP');
  assert.ok(calls.filter(name => name.endsWith('extract_table')).length >= 2, 'Expected both tables via MCP');
  assert.ok(calls.some(name => name.endsWith('click')) && calls.some(name => name.endsWith('set_value')));
  report.business = await site.verify();
}

async function test(parallelSite) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'wcu-opencode-'));
  let site, provider, fixture;
  try {
    site = parallelSite ?? await ordersSite();
    provider = scripted ? await scriptedProvider(site.url, parallelSite) : undefined;
    fixture = await browserFixture(process.platform === 'win32' ? 'auto' : 'off', { ...browserOptions(),
      ...(fanout && { WCU_MAX_BROWSER_SESSIONS: '4' }),
      WCU_ENABLED_TOOLS: JSON.stringify(fanout ? ['snapshot', 'set_value', 'close_window'] : ['find', 'snapshot', 'set_value', 'click', 'keypress', 'extract_table']),
    });
    await run(root, site, fixture, provider);
  } finally {
    site?.close?.();
    try { await fixture?.close(); } finally {
      provider?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
    if (provider?.failure) throw provider.failure;
  }
}
try {
  if (fanout) await withSite(test);
  else await test();
  Object.assign(report, { passed: true, status: 'PASS' });
} catch (error) {
  const unavailable = (error.code === 'ENOENT' && !report.version) ||
    (!scripted && report.providerError?.status === 429 && !report.calls.length);
  report.status = unavailable ? 'SKIP' : 'FAIL';
  report.reason = error.killed ? 'OpenCode timed out' : error.stderr?.trim().slice(-500) || error.message.slice(0, 500);
  process.exitCode = unavailable ? 77 : 1;
}
console.log(JSON.stringify({ ...report, durationMs: Math.round(performance.now() - started) }));
