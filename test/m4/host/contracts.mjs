// Self-test the observer without starting Codex or contacting any model.
import assert from 'node:assert/strict';
import { allowed, ownWindow } from './policy.mjs';
import { score } from './score.mjs';
import { rule, value } from './site.mjs';

const desktop = { task: 'desktop', hwnd: 303, pid: 404 };
const ids = new Set(['uia:rt:42-12']);
const target = { nativeWindowHandle: 303, elementId: 'uia:rt:42-12', value };
assert.ok(allowed(desktop, 'set_value', target, ids));
for (const patch of [{ nativeWindowHandle: 0 }, { elementId: 'uia:rt:42-13' }, { processId: 1 }, { value: 'other' },
  { activate: true }, { x: 1, y: 2 }, { includeScreenshot: true }, { browserTab: 't1' }]) {
  assert.equal(allowed(desktop, 'set_value', { ...target, ...patch }, ids), false);
}
const own = { nativeWindowHandle: 303, processId: 404 };
const filtered = ownWindow({ content: [{ text: JSON.stringify({ windows: [own, { ...own, processId: 400 },
  { ...own, nativeWindowHandle: 300 }], browserLane: 'unrelated' }) }] }, desktop.hwnd, desktop.pid);
assert.deepEqual(JSON.parse(filtered.content[0].text), { windows: [own] });
const spec = { task: 'form', urls: ['http://127.0.0.1:1/entry'] };
const open = { elementId: 'agent:new-tab', value: spec.urls[0] };
assert.equal(allowed(spec, 'set_value', open, ids), true);
assert.equal(allowed(spec, 'batch', { steps: [{ action: 'set_value', arguments: { ...open, value: open.value + '/extra' } }] }, ids), false);
const save = { experience: { operation: 'save', kind: 'do', note: rule } };
assert.equal(allowed(spec, 'batch', save, ids), false);
assert.equal(allowed({ ...spec, task: 'learn' }, 'batch', save, ids), true);
assert.equal(allowed(spec, 'screenshot', {}, ids), false);

const answers = [1, 2, 3, 4].map(n => 'TAG-0000000' + n);
const init = { event: 'initialize', connection: 1 };
const opens = answers.map((tag, page) => ({ event: 'start', connection: 1, action: 'set_value',
  id: page + 1, page, workspace: 'r' + (page + 1), allowed: true }));
const replies = opens.map((e, i) => ({ ...e, event: 'end', tags: [answers[i]] }));
const events = [init, ...opens, ...replies];
const result = { exit: 0, messages: [answers.join(' ')], completedSpawns: 4 };
const verdict = patch => score({ task: 'agents' }, { events, result, answers, overlap: 4, post: [], ...patch });
assert.ok(verdict({}).singleConnectionFanout);
for (const patch of [{ events: [init, ...events] }, { overlap: 3 }, { timedOut: true },
  { events: [init, ...opens.flatMap((e, i) => [e, replies[i]])] },
  { events: [init, ...opens.map(e => ({ ...e, workspace: 'shared' })), ...replies] }]) {
  const outcome = verdict(patch);
  assert.equal(outcome.success, true);
  assert.equal(outcome.singleConnectionFanout, false);
}
assert.equal(verdict({ result: { ...result, messages: [[...answers].reverse().join(' ')] } }).success, false);
const post = { page: 0, correct: true };
const form = posts => score({ task: 'form' }, {
  events: [init, opens[0], { ...replies[0], sawSaved: true }], result, answers: [], post: posts, notes: 0,
});
assert.equal(form([post]).success, true);
assert.equal(form([post, post]).success, false);
assert.equal(form([{ ...post, page: 1 }]).success, false);
