// Fork real, independently initialized clients for the broker contract and benchmark.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const frontPath = fileURLToPath(new URL('./frontend.mjs', import.meta.url));

export function startFrontend(env, args = []) {
  const child = fork(frontPath, [...(windows ? [] : ['--posix']), ...args], { env, silent: true, windowsHide: true });
  const ready = Promise.withResolvers();
  const initTimeout = setTimeout(() => {
    ready.reject(Error('Fixture frontend startup timed out'));
    child.kill();
  }, 15000);
  ready.promise.then(() => clearTimeout(initTimeout), () => clearTimeout(initTimeout));
  const pending = new Map();
  const events = [];
  let stderr = '';
  let next = 0;
  child.on('error', error => { ready.reject(error); stderr += error.message; });
  child.stdout.resume();
  child.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-2048); });
  const exited = new Promise(resolve => child.once('close', () => {
    const error = Error('Fixture frontend exited ' + stderr);
    ready.reject(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
    resolve();
  }));
  child.on('message', message => {
    if (message.ready) { ready.resolve(message); return; }
    if (message.event) { events.push(message); return; }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    if (message.error) {
      const { message: detail, ...fields } = message.error;
      waiter.reject(Object.assign(new Error(waiter.method + ' (' + child.pid + '): ' + detail), fields));
    }
    else waiter.resolve(message.value);
  });
  const front = {
    pid: child.pid, ready: ready.promise, events, exited,
    begin(method, payload = {}, { scope, budget } = {}) {
      const id = ++next;
      const waiter = { ...Promise.withResolvers(), method };
      pending.set(id, waiter);
      const timer = setTimeout(() => waiter.reject(Error('Fixture call timed out: ' + method)), 15000);
      const promise = waiter.promise.finally(() => { clearTimeout(timer); pending.delete(id); });
      promise.catch(() => {});
      child.send({ id, method, payload, scope, budget }, error => { if (error) waiter.reject(error); });
      return { promise, cancel() { child.send({ method: 'cancel', dispatchId: id }); } };
    },
    call(...args) { return front.begin(...args).promise; },
    async close() {
      const watchdog = setTimeout(() => child.kill(), 15000);
      try {
        if (child.connected) await front.call('close').catch(() => {});
        await exited;
      } finally { clearTimeout(watchdog); }
    },
    async kill() { if (child.exitCode === null) child.kill('SIGKILL'); await exited; },
  };
  return front;
}

// Initialization is measured separately. The wave ends at the slowest client.
export async function attachFrontends(fronts) {
  const attachStarted = performance.now();
  const attachments = await Promise.all(fronts.map(front => front.call('attach')));
  const coldAttachMs = Math.round(performance.now() - attachStarted);
  const startupLaunches = windows ? fronts.flatMap(front => front.events).filter(e => e.event === 'launch-bridge').length : undefined;
  if (windows) assert.ok(startupLaunches >= 1 && startupLaunches <= fronts.length);
  return { attachments, coldAttachMs, startupLaunches };
}
