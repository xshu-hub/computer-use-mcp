// One Codex stdio connection creates exactly one production MCP server. Do
// not pool, fan out, reorder, or manufacture tool successes in this observer.
import { spawn } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { buildZeroInjectionEnv } from '../../m2/integration/prod-entry-framework.mjs';
import { allowed, ownWindow, observe } from './policy.mjs';
import { value, rule } from './site.mjs';

const spec = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const env = buildZeroInjectionEnv(spec.root, spec.settings);
const child = spawn(process.execPath, [spec.entry], { cwd: spec.root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
const log = event => appendFileSync(path.join(spec.root, 'audit-' + process.pid + '.ndjson'),
  JSON.stringify({ time: Date.now(), connection: process.pid, ...event }) + '\n');
const write = (stream, obj) => stream.write(JSON.stringify(obj) + '\n');
const send = obj => write(process.stdout, obj);
const ids = new Set(), calls = new Map();
let invalidated = false;
child.once('exit', () => process.stdin.destroy());
child.stdin.on('error', () => process.exitCode = 1);
process.stdout.on('error', () => child.stdin.end());
const input = createInterface({ input: process.stdin });
input.on('close', () => child.stdin.end());
input.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') log({ event: 'initialize', capabilities: Object.keys(msg.params.capabilities || {}) });
  if (msg.method === 'tools/call') {
    const args = msg.params.arguments ?? {};
    const action = msg.params.name.replace(/^windows_computer_use_/, '');
    const op = args.testCase?.operation ?? args.experience?.operation;
    const index = spec.urls.indexOf(args.value);
    const event = { id: msg.id, action, op, fields: args.experience ? Object.keys(args.experience) : undefined, page: index < 0 ? undefined : index,
      workspace: args.browserSession ?? msg.params._meta?.['computer-use-mcp/browserSession'] ?? null,
      element: /^t[a-z0-9]+:\d+$/.test(args.elementId) ? args.elementId : undefined,
      tab: args.browserTab ?? args.elementId?.split(':')[0], steps: args.steps?.map(s => s.action) };
    const ok = allowed(spec, action, args, ids);
    log({ ...event, event: 'start', allowed: ok });
    if (!ok) {
      log({ ...event, event: 'end', error: 'OUT_OF_FIXTURE' });
      return send({ jsonrpc: '2.0', id: msg.id, result: { isError: true,
        content: [{ type: 'text', text: 'OUT_OF_FIXTURE: Only the assigned test target and requested actions are available.' }] } });
    }
    calls.set(msg.id, event);
  }
  write(child.stdin, msg);
});

createInterface({ input: child.stdout }).on('line', async line => {
  const msg = JSON.parse(line);
  const event = calls.get(msg.id);
  if (event && !msg.method) {
    calls.delete(msg.id);
    let result = msg.result;
    if (event.action === 'list_windows' && spec.hwnd && result) {
      try { result = msg.result = ownWindow(result, spec.hwnd, spec.pid); }
      catch {
        result = msg.result = { isError: true, content: [{ type: 'text', text: 'Fixture window unavailable.' }] };
      }
    }
    const text = (result?.content ?? []).map(c => c.text ?? '').join('\n');
    const error = result?.isError || msg.error ? text.match(/\b[A-Z][A-Z_]{4,}\b/)?.[0] ?? 'ERROR' : undefined;
    const observation = observe.includes(event.action);
    if (spec.hwnd && observation) for (const [id] of text.matchAll(/uia:rt:[0-9-]+/g)) ids.add(id);
    const entry = text.split('\n').find(line => /textbox "Test entry"/.test(line))?.match(/\[(t[a-z0-9]+:\d+)\]/)?.[1];
    if (!invalidated && spec.invalidate && entry && !error) {
      invalidated = true;
      const response = await fetch(spec.invalidate, { method: 'POST', signal: AbortSignal.timeout(5500) }).catch(() => null);
      log({ event: 'replace', ack: response?.status === 204 });
    }
    let meta = {};
    try { meta = JSON.parse(result.content[0].text); } catch {}
    log({ ...event, event: 'end', error, opened: meta.opened?.id, entry,
      sawValue: text.includes(value), sawSaved: text.includes('Saved ' + value),
      sawArchive: text.includes('Archive only'), sawRule: text.includes(rule),
      stale: !!error && /stale|detached|no longer|not found|Could not find node/i.test(text),
      images: (result?.content ?? []).filter(c => c.type === 'image').length,
      tags: [...new Set(text.match(/TAG-[A-F0-9]{8}/g) ?? [])] });
  }
  send(msg);
});
