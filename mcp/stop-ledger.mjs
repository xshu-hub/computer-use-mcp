import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { standardWindowsShell, runtimeWindowsHelper } from './native-helpers.mjs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { RpcFramer } from './protocol.mjs';
import { controlHost, DEFAULT_POWERSHELL, STOPPED, windowsEnv, windowsScript, WORK_DIR } from './takeover.mjs';

const script = fileURLToPath(new URL('../scripts/windows-takeover.ps1', import.meta.url));
const privateEnv = new Set(['WCU_APPROVAL_SECRET', 'WCU_APPROVAL_LEDGER', 'ELECTRON_RUN_AS_NODE']);

// A shell override selects the actual UIA worker, not the control plane.
// Resolve pwsh on the caller's PATH before starting the native coordinator.
function controlLaunch(shell, env, role) {
  if (process.platform !== 'win32' || env.WCU_DISABLE_PRECOMPILED === '1' || !standardWindowsShell(shell))
    return { host: controlHost(shell, env, role) };
  let workerShell;
  if (role === 'desktop' && /^pwsh/i.test(shell)) {
    const search = env.PATH ?? env.Path ?? '';
    for (const dir of search.split(path.delimiter)) {
      const candidate = path.join(dir.replace(/^"|"$/g, ''), 'pwsh.exe');
      if (!path.isAbsolute(candidate)) continue;
      try {
        if (statSync(candidate).isFile()) { workerShell = candidate; break; }
      } catch { /* Keep looking on PATH. */ }
    }
    if (!workerShell) return {};
  }
  return { host: runtimeWindowsHelper(role === 'desktop' ? 'desktop' : 'control', env), workerShell };
}

export class NativeControlClient extends EventEmitter {
  constructor(role, { powershell = DEFAULT_POWERSHELL, controlRoot, fixture, env = process.env } = {}) {
    super();
    if (fixture && (process.env.NODE_ENV !== 'test' || !/^[0-9a-f]{32}$/.test(fixture))) {
      throw new TypeError('A native test fixture requires NODE_ENV=test and a random 32-character hex id');
    }
    this.role = role;
    this.powershell = powershell;
    this.controlRoot = controlRoot;
    this.fixture = fixture;
    this.env = env;
    this.sequence = 0;
    this.pending = new Map();
  }

  get nativeArgs() {
    return [
      ...(this.controlRoot ? ['-ControlRoot', windowsScript(this.controlRoot)] : []),
      ...(this.fixture ? ['-Fixture', this.fixture] : []),
    ];
  }

  start() {
    if (this.closed) return Promise.reject(new Error('COMPUTER_USE_STOPPING'));
    const child = this.child;
    // A terminated child can still have a resolved startup promise until
    // 'close' drains its pipes. Only new calls can join the next generation.
    if (child && (child.killed || child.exitCode !== null || child.signalCode !== null || child.stdin.destroyed)) {
      return this.childClosed.then(() => this.start());
    }
    return this.starting ??= this.spawn();
  }

  async spawn() {
    // A validated isolated fixture uses only the control assembly. Its
    // coordinator deletes private markers and never loads desktop recovery.
    const { host, workerShell } = controlLaunch(this.powershell, this.env, this.fixture ? 'fixture' : this.role);
    const args = host ? [] : [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', windowsScript(script),
    ];
    args.push('-Role', this.role);
    if (host && workerShell) args.push('-WorkerShell', workerShell);
    args.push(...this.nativeArgs);
    const env = Object.fromEntries(Object.entries(this.env).filter(([name]) => !privateEnv.has(name.toUpperCase())));
    const child = this.child = spawn(host ?? this.powershell, args, {
      cwd: WORK_DIR,
      env: windowsEnv(env, Object.keys(env).filter(name => name.startsWith('WCU_'))),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
    const closed = this.childClosed = new Promise(resolve => child.once('close', resolve));
    return new Promise((resolve, reject) => {
      const failed = (error, terminate) => {
        if (this.child !== child) return;
        this.child = undefined;
        this.starting = undefined;
        clearTimeout(timer);
        if (terminate && child.exitCode === null && child.signalCode === null) child.kill();
        reject(error);
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
        if (!this.closed) this.emit('unavailable', error);
      };
      const timer = setTimeout(() => failed(new Error('COMPUTER_USE_NATIVE_CONTROL_START_TIMEOUT'), true), 15000);
      child.stdin.on('error', error => failed(error, true));
      child.on('error', error => failed(error, true));
      closed.then(() => failed(new Error(`COMPUTER_USE_NATIVE_CONTROL_DISCONNECTED${stderr ? ': ' + stderr.trim() : ''}`)));
      const framer = new RpcFramer({
        allowHeaders: false,
        maxBytes: 64 * 1024 * 1024,
        onError: error => failed(error, true),
        onMessage: message => {
          if (this.child !== child) return;
          if (message?.kind === 'ready') {
            this.root = message.root;
            clearTimeout(timer);
            this.emit('notification', message);
            resolve(message);
          } else if (message?.kind) {
            this.emit('notification', message);
          } else {
            const pending = this.pending.get(message?.id);
            if (!pending) return;
            this.pending.delete(message.id);
            if (message.ok === true) pending.resolve(message);
            else pending.reject(new Error(message.error || 'COMPUTER_USE_NATIVE_CONTROL_FAILED'));
          }
        },
      });
      child.stdout.on('data', chunk => framer.push(chunk));
    });
  }

  async send(command, fields = {}, timeoutMs = 30000) {
    await this.start();
    const child = this.child;
    if (this.closed || !child) throw new Error('COMPUTER_USE_NATIVE_CONTROL_DISCONNECTED');
    const id = ++this.sequence;
    let timer;
    try {
      return await new Promise((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        timer = setTimeout(() => reject(new Error('COMPUTER_USE_NATIVE_CONTROL_TIMEOUT')), timeoutMs);
        child.stdin.write(JSON.stringify({ ...fields, command, id }) + '\n', error => { if (error) reject(error); });
      });
    } finally {
      clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  async close() {
    this.closed = true;
    const child = this.child;
    if (!child) return this.childClosed;
    child.stdin.end();
    return this.childClosed;
  }
}

export class StopLedger {
  constructor(options = {}) {
    this.native = new NativeControlClient('stop', options);
    this.latch = options.stopLatchUntilResume === true;
    this.listeners = new Set();
    this.native.on('notification', ({ state }) => { if (state) this.update(state); });
    this.native.on('unavailable', error => {
      this.snapshot = undefined;
      for (const listener of this.listeners) listener(undefined, error);
    });
  }

  // Pass these to the takeover UI helper so the keyboard thread marks the same ledger.
  get nativeArgs() { return ['-SharedLedger', ...(this.latch ? ['-StopLatchUntilResume'] : []), ...this.native.nativeArgs]; }

  update(state) {
    const previous = this.snapshot;
    if (previous && (previous.stopGeneration > state.stopGeneration ||
      (previous.stopGeneration === state.stopGeneration && previous.resumeGeneration > state.resumeGeneration))) return;
    this.snapshot = Object.freeze(state);
    if (previous?.stopGeneration !== state.stopGeneration || previous?.latched !== state.latched ||
      previous?.explicitOnly !== state.explicitOnly) {
      for (const listener of this.listeners) listener(this.snapshot);
    }
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async start() {
    await this.native.start();
    return this.snapshot;
  }

  async request(command, fields) {
    const result = await this.native.send(command, fields);
    this.update(result.state);
    return { state: this.snapshot, accepted: result.accepted === true };
  }

  async read() { return (await this.request('read')).state; }
  async publish(source = 'local-stop') { return (await this.request('publish', { source, latch: this.latch })).state; }

  async admit(source, { latch = this.latch } = {}) {
    const { state, accepted } = await this.request('admit', { source, latch });
    if (!accepted || state.latched) throw new Error(STOPPED);
    return state;
  }

  async check(expectedGeneration) {
    const state = await this.read();
    if (state.latched || state.stopGeneration !== expectedGeneration) throw new Error(STOPPED);
    return state;
  }

  resume(expectedGeneration, { source = 'local-resume', trustedTurn = false, latch = this.latch } = {}) {
    if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) throw new TypeError('Expected stop generation is required');
    return this.request(trustedTurn ? 'turn' : 'resume', { expectedGeneration, source, latch });
  }

  close() { return this.native.close(); }
}

export { STOPPED };
