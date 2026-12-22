import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserCallSlots, BrowserScreenshotSlots, BrowserTargetQueue, browserError, checkBrowserRequest, waitForBrowser, waitForBrowserEvent } from './browser-target-queue.mjs';
import { createAssistLifecycle } from './assist-lifecycle.mjs';

export const AGENT_NEW_TAB = 'agent:new-tab';
export { NEW_TAB as BROWSER_NEW_TAB } from './catalog.mjs';
export const isAgentBrowserKey = key => key === 'agent';

export const BIDI_TAB_HINT = 'Use set_value with elementId new-tab and a URL to open a background Gecko tab. The DOM outline is approximate. MCP starts Firefox without a window or connects to the endpoint set in WCU_BROWSER_BIDI_URL.';

const ELEMENT_LIMIT = 20000;
const MAX_LISTED_TABS = 40;

// Browser titles can contain arbitrary UTF-16. Never split an emoji or emit
// a lone surrogate, which the broker's strict JSON encoder must reject.
export function clipBrowserText(text, max) {
  if (text.length <= max) return text.toWellFormed();
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '').toWellFormed() + '…';
}

// Apply the display limit after workspace filtering, before inspecting titles
// and URLs. Do not truncate tab data used for navigation or ownership checks.
export function browserTabListing(visible, describe) {
  const tabs = visible.slice(0, MAX_LISTED_TABS).map(tab => {
    const info = describe(tab);
    return { ...info, title: clipBrowserText(info.title || '', 120), url: clipBrowserText(info.url || '', 200) };
  });
  return { tabs, ...(visible.length > tabs.length ? { moreTabs: visible.length - tabs.length } : {}) };
}

// Keep the two per-document maps in sync for both browser backends. An
// element seen again moves to the back without changing its public id.
export function browserElementId(tab, byKey, key, reference, allocate) {
  let number = byKey.get(key);
  if (number === undefined) {
    if (byKey.size >= ELEMENT_LIMIT) {
      const oldest = byKey.keys().next().value;
      tab.ids.delete(byKey.get(oldest));
      byKey.delete(oldest);
    }
    number = allocate();
    tab.ids.set(number, reference);
  } else {
    byKey.delete(key);
  }
  byKey.set(key, number);
  return `${tab.key}:${number}`;
}

export function workspaceDirectory(connectionId, name) {
  return 'workspace-' + createHash('sha256').update(connectionId + '\0' + name).digest('hex');
}

const DEFAULTS = {
  maxBrowserSessions: 16,
  maxTabsPerSession: 8,
  maxTotalTabs: 32,
  maxBrowserProcesses: 4,
  maxInFlightBrowserCalls: 16,
  maxConcurrentScreenshots: 4,
  browserSessionIdleMs: 600000,
  namedBrowserVisibility: 'inherit',
  signInPolicy: 'share_tabs',
};
const workspaceName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function missing(element) {
  return element
    ? browserError('BROWSER_ELEMENT_STALE', 'read the page again for a current element reference')
    : browserError('BROWSER_TAB_NOT_FOUND', 'call list_windows for current tab ids');
}

export class BrowserWorkspaces {
  #scope = new AsyncLocalStorage();
  #connections = new Map();
  #references = new Map();
  #browserReferences = new Map();
  #browserAliases = new Map();
  #controllers = new WeakMap();
  #claims = new WeakMap();
  #defaultClaims = new WeakMap();
  #targets = new WeakMap();
  #waiting = new Set();
  #detachedDownloads = new Map();

  constructor({ concurrency, downloadRoot, desktop, revalidate, releaseWorkspace, onWorkspaceClosed, now = Date.now }) {
    this.concurrency = concurrency;
    this.downloadRoot = downloadRoot;
    this.desktop = desktop;
    this.revalidate = revalidate;
    this.releaseWorkspace = releaseWorkspace;
    this.onWorkspaceClosed = onWorkspaceClosed;
    this.now = now;
  }

  get current() { return this.#scope.getStore(); }

  get limits() {
    return { ...DEFAULTS, ...(typeof this.concurrency === 'function' ? this.concurrency() : this.concurrency) };
  }

  scope(context) {
    const { connectionId, principal } = context;
    const browserSession = context.browserSession ?? 'default';
    if (typeof connectionId !== 'string' || !connectionId || connectionId.includes('\0') || principal == null) {
      throw new TypeError('Browser workspace requires a server connection and principal');
    }
    if (typeof browserSession !== 'string' || !workspaceName.test(browserSession)) {
      throw browserError('INVALID_ARGUMENTS', 'invalid browserSession name');
    }
    return { connectionId, principal, name: browserSession };
  }

  workspace(context, create = true) {
    const { connectionId, principal, name: browserSession } = this.scope(context);
    let principals = this.#connections.get(connectionId);
    let sessions = principals?.get(principal);
    let workspace = sessions?.get(browserSession);
    if (workspace?.abort.signal.aborted && create) throw browserError('BROWSER_BUSY', 'the browser workspace is closing');
    if (workspace || !create) return workspace;
    const named = browserSession !== 'default';
    if (named && (sessions?.size ?? 0) - Number(sessions?.has('default') ?? false) >= this.limits.maxBrowserSessions) {
      throw browserError('BROWSER_SESSION_LIMIT_REACHED', `All ${this.limits.maxBrowserSessions} named workspaces are occupied. Reuse your browserSession or release a finished task with close_window({browserSession}).`);
    }
    if (!principals) this.#connections.set(connectionId, principals = new Map());
    if (!sessions) principals.set(principal, sessions = new Map());
    const directory = named ? workspaceDirectory(connectionId, browserSession) : undefined;
    workspace = {
      connectionId, principal, name: browserSession, named, directory,
      downloads: named ? path.join(this.downloadRoot, directory) : this.downloadRoot,
      generation: randomBytes(16).toString('hex'),
      abort: new AbortController(), active: new Set(), calls: new Set(), tabs: new Set(), defaultTabs: new Set(), bindings: new Map(),
      aliases: new Map(), elements: new Map(), outlines: new WeakMap(), lastUsed: this.now(), sessions,
      assist: createAssistLifecycle(), tabAssists: new Map(),
    };
    sessions.set(browserSession, workspace);
    return workspace;
  }

  describe(workspace) {
    return Object.freeze({ name: workspace.name, named: workspace.named, directory: workspace.directory, generation: workspace.generation });
  }

  assist(context, create = true) {
    const workspace = this.workspace(context, create);
    if (workspace && context.browserTab) {
      let lifecycle = workspace.tabAssists.get(context.browserTab);
      if (!lifecycle && create) {
        lifecycle = createAssistLifecycle();
        workspace.tabAssists.set(context.browserTab, lifecycle);
      }
      return lifecycle ?? null;
    }
    return workspace?.assist ?? null;
  }

  assistSnapshot(context, create = true) {
    return this.assist(context, create)?.snapshot() ?? { schemaVersion: 1, status: 'idle' };
  }

  #wake(workspace) {
    for (const waiter of this.#waiting) {
      if (waiter.connectionId === workspace.connectionId && waiter.principal === workspace.principal) waiter.resolve();
    }
  }

  #pinned(workspace) {
    const now = this.now();
    for (const [id, request] of workspace.libraryRequests ?? []) {
      if (request.expires <= now) workspace.libraryRequests.delete(id);
    }
    if (workspace.libraryRequests?.size) return true;
    for (const lifecycle of [workspace.assist, ...workspace.tabAssists.values()]) {
      if (['waiting', 'requested'].includes(lifecycle.snapshot().status)) return true;
    }
    for (const [item, owner] of this.#detachedDownloads) {
      if (owner.workspace !== workspace) continue;
      if (now - owner.progressAt < Math.max(this.limits.browserSessionIdleMs, 1800000)) return true;
      this.#detachedDownloads.delete(item);
    }
    return false;
  }

  // A download can outlive the tab which initiated it. Keep the context alive
  // without retaining the closed tab or exposing its old public references.
  downloadProgress(browser, params) {
    for (const [item, owner] of this.#detachedDownloads) {
      if (owner.browser !== browser || item.guid !== params.guid) continue;
      if (params.state !== 'inProgress') {
        this.#detachedDownloads.delete(item);
        this.#wake(owner.workspace);
      } else if (params.receivedBytes > (item.bytes ?? 0)) {
        item.bytes = params.receivedBytes;
        owner.progressAt = this.now();
      }
    }
  }

  async #waitForSpace(context, discovery, ms) {
    const { connectionId, principal } = context;
    const sessions = this.#connections.get(connectionId)?.get(principal);
    let oldest;
    for (const ws of sessions?.values() ?? []) {
      if (!ws.named) continue;
      // Let an in-progress release finish before disposing another context.
      if (ws.closing) { oldest = null; break; }
      if (ws.active.size || ws.tabs.size || ws.aliases.size || this.#pinned(ws)) continue;
      if (!oldest || ws.lastUsed < oldest.lastUsed) oldest = ws;
    }
    const cancel = new AbortController();
    const signal = context.signal ? AbortSignal.any([context.signal, cancel.signal]) : cancel.signal;
    await waitForBrowserEvent(ms, { signal, deadlineAt: context.deadlineAt }, resolve => {
      const waiter = { connectionId, principal, discovery, cancel, resolve };
      this.#waiting.add(waiter);
      if (oldest) void this.close(oldest).catch(() => {});
      return () => this.#waiting.delete(waiter);
    });
    checkBrowserRequest({ signal, deadlineAt: context.deadlineAt });
  }

  async run(context, execute, { discovery = false } = {}) {
    checkBrowserRequest(context);
    const until = Date.now() + 2000;
    let workspace;
    // Claim and mark active in the same turn. A competing opener must never
    // reclaim a workspace between allocation and its first tab reservation.
    let waiting = false, doneWaiting;
    try {
      while (!workspace) {
        try { workspace = this.workspace(context); }
        catch (error) {
          const remaining = until - Date.now();
          if (error.code !== 'BROWSER_SESSION_LIMIT_REACHED' || remaining <= 0) throw error;
          if (!waiting) {
            waiting = true;
            try { doneWaiting = context.onBrowserResourceWait?.(); } catch { /* Display is optional. */ }
          }
          await this.#waitForSpace(context, discovery, remaining);
          checkBrowserRequest(context);
        }
      }
    } finally {
      try { doneWaiting?.(); } catch { /* Preserve the original admission result. */ }
    }
    if (this.current?.workspace === workspace && this.current.context === context &&
        (!this.current.discovery || discovery)) return execute(this.current);
    const cancel = new AbortController();
    const signals = [workspace.abort.signal, cancel.signal];
    if (context.signal) signals.push(context.signal);
    const signal = AbortSignal.any(signals);
    const call = { workspace, context, signal, cancel, discovery, admitted: new Map(), sharedCalls: new Map() };
    const done = Promise.withResolvers();
    workspace.active.add(done.promise);
    workspace.calls.add(call);
    try {
      return await this.#scope.run(call, async () => {
        checkBrowserRequest(this.request());
        return execute(call);
      });
    } finally {
      await Promise.allSettled([...call.sharedCalls.values()].map(async pending => (await pending)()));
      await Promise.allSettled([...call.admitted.values()].map(async pending => (await pending)()));
      workspace.lastUsed = this.now();
      workspace.active.delete(done.promise);
      workspace.calls.delete(call);
      done.resolve();
      if (!workspace.active.size && !workspace.tabs.size) this.#wake(workspace);
    }
  }

  async runWithHeldTarget(context, tab, { mode = 'batch', native = false } = {}, execute) {
    return this.run(context, call =>
      this.#scope.run({ ...call, target: { tab, native, mode } }, () => execute(call)),
    );
  }

  request(legacy) {
    const call = this.current;
    if (!call) return legacy;
    return {
      ...legacy,
      ...call.context,
      ...(Number.isFinite(legacy?.deadlineAt) && legacy.deadlineAt < (call.context.deadlineAt ?? Infinity) && { deadlineAt: legacy.deadlineAt }),
      signal: call.signal,
      get cancelled() { return call.signal.aborted || call.context.cancelled || legacy?.cancelled; },
    };
  }

  controller(browser) {
    const physical = browser.physicalBrowser ?? browser;
    let controller = this.#controllers.get(physical);
    if (!controller) {
      controller = { targets: new BrowserTargetQueue(), windows: new BrowserTargetQueue(), screenshots: new BrowserScreenshotSlots(),
        calls: new BrowserCallSlots(), get inFlight() { return this.calls.active; }, tabs: new Map() };
      this.#controllers.set(physical, controller);
    }
    return controller;
  }

  admit(browser) {
    const call = this.current;
    if (!call?.workspace.named) return;
    const controller = this.controller(browser);
    if (call.target?.tab?.activeReplayLease && this.controller(call.target.tab.browser) === controller) return;
    if (!call.admitted.has(controller)) {
      call.admitted.set(controller, controller.calls.acquire(this.limits.maxInFlightBrowserCalls, this.request()));
    }
    return call.admitted.get(controller);
  }

  admitShared(browser) {
    const call = this.current;
    if (!call?.workspace.named || !browser.physicalBrowser) return;
    const controller = this.controller(browser);
    let pending = call.sharedCalls.get(controller);
    if (!pending) {
      pending = this.remoteLease(browser, { kind: 'call', limit: this.limits.maxInFlightBrowserCalls }, this.request());
      call.sharedCalls.set(controller, pending);
    }
    return pending;
  }

  reserve(workspace, browser, targetId) {
    const controller = this.controller(browser);
    const key = targetId ?? Symbol();
    if (workspace.tabs.size >= this.limits.maxTabsPerSession ||
        (!controller.tabs.has(key) && controller.tabs.size >= this.limits.maxTotalTabs)) {
      throw browserError('BROWSER_TAB_LIMIT_REACHED', 'the browser tab limit was reached');
    }
    const ticket = { workspace, controller, key, tab: null };
    workspace.tabs.add(ticket);
    controller.tabs.set(key, (controller.tabs.get(key) ?? 0) + 1);
    return ticket;
  }

  uncount({ controller, key }) {
    const count = controller.tabs.get(key);
    if (count > 1) controller.tabs.set(key, count - 1);
    else controller.tabs.delete(key);
  }

  release(ticket) {
    if (!ticket.workspace.tabs.delete(ticket)) return;
    this.uncount(ticket);
    if (ticket.tab) this.#claims.get(ticket.tab)?.delete(ticket.workspace);
    if (!ticket.workspace.tabs.size) this.#wake(ticket.workspace);
  }

  claim(tab, workspace, { created = false, ticket } = {}) {
    let claims = this.#claims.get(tab);
    const existing = claims?.get(workspace);
    if (existing) return existing;
    if (!claims) this.#claims.set(tab, claims = new Map());
    if (claims.size && (!tab.sharedWorkspaces?.has(workspace) || tab.workspaceOwner && !tab.sharedWorkspaces.has(tab.workspaceOwner))) {
      throw missing(false);
    }
    ticket ??= this.reserve(workspace, tab.browser, tab.targetId);
    if (ticket.key !== tab.targetId) {
      this.uncount(ticket);
      ticket.key = tab.targetId;
      ticket.controller.tabs.set(ticket.key, (ticket.controller.tabs.get(ticket.key) ?? 0) + 1);
    }
    ticket.tab = tab;
    ticket.created = created;
    claims.set(workspace, ticket);
    if (created) tab.workspaceOwner = workspace;
    return ticket;
  }

  allowShare(tab, from, to) {
    if (!this.#claims.get(tab)?.has(from)) throw missing(false);
    tab.sharedWorkspaces ??= new Set();
    tab.sharedWorkspaces.add(from);
    tab.sharedWorkspaces.add(to);
  }

  visible(tab, workspace) {
    if (tab.closed || tab.unpublished) return false;
    if (tab.workspaceOwner && tab.workspaceOwner !== workspace && !tab.sharedWorkspaces?.has(workspace)) return false;
    const claims = this.#claims.get(tab);
    if (claims?.size && !claims.has(workspace) && !tab.sharedWorkspaces?.has(workspace)) return false;
    return !workspace?.named || Boolean(claims?.has(workspace) || tab.sharedWorkspaces?.has(workspace) ||
      (!tab.opened && ['user', 'extension', 'configured'].includes(tab.browser.source)));
  }

  publicKey(tab, workspace = this.current?.workspace) {
    if (!workspace) return tab.key;
    let ref = workspace.aliases.get(tab.key);
    if (!ref) {
      ref = 't' + randomBytes(12).toString('hex');
      workspace.aliases.set(tab.key, ref);
      this.#references.set(ref, { tab, workspace });
    }
    return ref;
  }

  browserKey(key, workspace) {
    const { connectionId, principal } = workspace;
    let principals = this.#browserAliases.get(connectionId);
    if (!principals) this.#browserAliases.set(connectionId, principals = new Map());
    let browserKeys = principals.get(principal);
    if (!browserKeys) principals.set(principal, browserKeys = new Map());
    let alias = browserKeys.get(key);
    if (!alias) {
      alias = 'b' + randomBytes(12).toString('hex');
      browserKeys.set(key, alias);
      this.#browserReferences.set(alias, { key, connectionId, principal });
    }
    return alias;
  }

  browserFor(alias, workspace) {
    const entry = this.#browserReferences.get(alias);
    if (!entry || entry.connectionId !== workspace.connectionId || entry.principal !== workspace.principal) {
      throw missing(false);
    }
    return entry.key;
  }

  sessionForReference(context, key) {
    const ref = this.#references.get(key);
    if (!ref || ref.workspace.connectionId !== context.connectionId || ref.workspace.principal !== context.principal ||
        ref.workspace.abort.signal.aborted || !this.visible(ref.tab, ref.workspace)) return;
    return ref.workspace.name;
  }

  lookup(key, workspace, element = false) {
    const ref = this.#references.get(key);
    if (!ref || ref.tab.closed || ref.workspace.connectionId !== workspace.connectionId || ref.workspace.principal !== workspace.principal) {
      throw missing(element);
    }
    if (ref.workspace.name !== workspace.name) throw browserError('BROWSER_SESSION_MISMATCH',
      ref.workspace.named
        ? 'This tab belongs to a different workspace. Use the original browserSession with this tab.'
        : 'This tab belongs to the default workspace. Use browserSession "default" with this tab.');
    if (!this.visible(ref.tab, workspace)) throw missing(element);
    return ref.tab;
  }

  issued(workspace, tab, number) {
    const issued = workspace.elements?.get(tab.key);
    return issued && issued.document === tab.document && issued.numbers.has(number);
  }

  publish(value, tabs, workspace = this.current?.workspace, references = new Map(), browserKeys = new Set()) {
    if (!workspace) return value;
    if (typeof value === 'string') {
      return value.replace(/\b(?:t[0-9a-z]+(?::(?:address|\d+))?|b[0-9a-z]+)\b/g, token => {
        if (token.startsWith('b')) return browserKeys.has(token) ? this.browserKey(token, workspace) : token;
        const key = token.split(':')[0];
        const tab = tabs.get(key);
        if (references.has(key) && (!tab || tab.closed)) return references.get(key) + token.slice(key.length);
        if (!tab || !this.visible(tab, workspace)) return token;
        const ref = this.publicKey(tab, workspace) + token.slice(key.length);
        const element = /^t[0-9a-z]+:(\d+)$/.exec(ref);
        if (element) {
          let issued = workspace.elements.get(tab.key);
          if (!issued || issued.document !== tab.document) {
            workspace.elements.set(tab.key, issued = { document: tab.document, numbers: new Set() });
          }
          issued.numbers.delete(element[1]);
          if (issued.numbers.size >= ELEMENT_LIMIT) issued.numbers.delete(issued.numbers.values().next().value);
          issued.numbers.add(element[1]);
        }
        return ref;
      });
    }
    if (Array.isArray(value)) return value.map(item => this.publish(item, tabs, workspace, references, browserKeys));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) =>
        [key, key === 'screenshot' ? item : this.publish(item, tabs, workspace, references, browserKeys)]));
    }
    return value;
  }

  trackDefault(tab, workspace, { created = false } = {}) {
    if (!workspace || workspace.named || !tab) return;
    let claims = this.#defaultClaims.get(tab);
    if (!claims) this.#defaultClaims.set(tab, claims = new Map());
    const existing = claims.get(workspace);
    if (existing) {
      if (created) existing.created = true;
      return existing;
    }
    const entry = { tab, workspace, created };
    claims.set(workspace, entry);
    workspace.defaultTabs.add(entry);
    if (created) tab.workspaceOwner = workspace;
    return entry;
  }

  releaseDefault(entry) {
    if (!entry?.workspace) return;
    entry.workspace.defaultTabs?.delete(entry);
    if (entry.tab) {
      const claims = this.#defaultClaims.get(entry.tab);
      claims?.delete(entry.workspace);
      if (claims && !claims.size) this.#defaultClaims.delete(entry.tab);
    }
  }

  hasRemainingWorkspaces(connectionId, principal) {
    const sessions = this.#connections.get(connectionId)?.get(principal);
    return Boolean(sessions && sessions.size > 0);
  }

  workspaceCount() {
    let count = 0;
    for (const principals of this.#connections.values()) {
      for (const sessions of principals.values()) count += sessions.size;
    }
    return count;
  }

  forget(tab) {
    const workspace = tab.workspaceOwner;
    if (workspace?.named && !workspace.abort.signal.aborted) {
      for (const item of tab.downloads ?? []) if (item.state === 'inProgress') {
        this.#detachedDownloads.set(item, { workspace, browser: tab.browser, progressAt: item.progressAt ?? this.now() });
      }
    }
    for (const ticket of this.#claims.get(tab)?.values() ?? []) this.release(ticket);
    for (const entry of [...(this.#defaultClaims.get(tab)?.values() ?? [])]) this.releaseDefault(entry);
    for (const [key, ref] of this.#references) {
      if (ref.tab !== tab) continue;
      this.#references.delete(key);
      ref.workspace.tabAssists.get(key)?.close();
      ref.workspace.tabAssists.delete(key);
      ref.workspace.aliases.delete(tab.key);
      ref.workspace.elements.delete(tab.key);
      this.#wake(ref.workspace);
    }
  }

  hasOtherClaims(tab, workspace) {
    if ([...this.#claims.get(tab)?.keys() ?? []].some(owner => owner !== workspace)) return true;
    return [...this.#defaultClaims.get(tab)?.keys() ?? []].some(owner => owner !== workspace);
  }

  publicEntries(tab) {
    return [...this.#references].filter(([, ref]) => ref.tab === tab && this.visible(tab, ref.workspace));
  }

  target(tab, workspace, routing = {}) {
    const target = Object.freeze({
      kind: 'browser-tab', browser: this.browserKey(tab.browser.key, workspace), browserTab: this.publicKey(tab, workspace),
      visible: !tab.browser.headless, workspaceGeneration: workspace.generation, ...routing,
    });
    this.#targets.set(target, tab);
    return target;
  }

  physicalTarget(target, workspace) {
    const tab = this.#targets.get(target);
    if (!tab || this.lookup(target.browserTab, workspace) !== tab) throw missing(false);
    return tab;
  }

  assertLive(tab, request) {
    checkBrowserRequest(request);
    if ((tab.browser.physicalBrowser ?? tab.browser).policyRetired) {
      throw browserError('BROWSER_SIGNIN_POLICY_CONFLICT', 'the profile sign-in configuration changed');
    }
    if (tab.browser.cdp.closed) throw browserError('BROWSER_DISCONNECTED', 'the browser connection closed');
    if (tab.closed) throw missing(false);
  }

  async runTarget(tab, { mode, native = false, immediate = false, context } = {}, execute) {
    const call = this.current;
    const request = this.request(context);
    this.assertLive(tab, request);
    await this.admit(tab.browser);
    await this.admitShared(tab.browser);
    const queue = this.controller(tab.browser).targets;
    const held = call?.target;
    if (held?.tab === tab) {
      if (native && !held.native) return this.native('write', execute, { nonBlocking: true });
      return execute();
    }
    const enter = (tryOnly, entered = () => {}) => queue.run(tab.targetId, { mode, context: request, immediate: tryOnly || immediate }, async () => {
      this.assertLive(tab, request);
      const cleanup = await this.remoteLease(tab.browser, {
        kind: 'target', targetId: tab.targetId, mode: mode ?? 'write', immediate: tryOnly || immediate,
      }, request);
      try {
        entered();
        if (call && this.revalidate && !tab.unpublished) await this.revalidate(call.context, this.target(tab, call.workspace));
        this.assertLive(tab, request);
        if (!call) return await execute();
        return await this.#scope.run({ ...call, target: { tab, native, mode } }, execute);
      } finally { await cleanup?.(); }
    });
    if (!native || !call) return enter(false);
    while (true) {
      await queue.available(tab.targetId, request);
      let retry = false;
      const result = await this.native(mode ?? 'write', async () => {
        let entered = false;
        try { return await enter(true, () => { entered = true; }); }
        catch (error) {
          if (error.code !== 'COMPUTER_USE_BUSY' || entered) throw error;
          retry = true;
        }
      });
      if (!retry) return result;
      await waitForBrowser(delay(20), request);
    }
  }

  async remoteLease(browser, params, request) {
    if (!browser.physicalBrowser) return;
    const { cdp } = browser;
    const waitId = randomUUID();
    const pending = cdp.send('WCU.acquireLease', {
      ...params, waitId, deadlineAt: request?.deadlineAt ?? Date.now() + 30000,
    }, undefined, 0);
    const release = lease => cdp.send('WCU.releaseLease', { lease }, undefined, 3000).catch(() => {});
    try {
      const { lease } = await waitForBrowser(pending, request);
      return () => release(lease);
    } catch (error) {
      void cdp.send('WCU.cancelWait', { waitId }, undefined, 3000).catch(() => {});
      void pending.then(({ lease }) => release(lease), () => {});
      throw error;
    }
  }

  async native(mode, execute, { nonBlocking = false, sharedSignal } = {}) {
    const call = this.current;
    if (!call) return execute();
    if (!this.desktop?.runTransaction) throw browserError('BROWSER_BUSY', 'a desktop transaction is required for the visible browser operation');
    const admitted = sharedSignal ?? call.signal;
    return this.desktop.runTransaction({ kind: 'desktop-browser' }, mode,
      { ...call.context, signal: admitted, ...(nonBlocking ? { nonBlocking: true } : {}) }, async transaction => {
        const signal = transaction?.signal;
        const cancel = () => call.cancel.abort();
        if (signal?.aborted) cancel();
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          checkBrowserRequest(sharedSignal ? { signal: sharedSignal } : this.request());
          return await execute(transaction);
        } finally {
          signal?.removeEventListener('abort', cancel);
        }
      });
  }

  async capture(browser, execute) {
    if (!this.current?.workspace.named) return execute();
    await this.admit(browser);
    if (browser.physicalBrowser) {
      const release = await this.remoteLease(browser, { kind: 'screenshot', limit: this.limits.maxConcurrentScreenshots }, this.request());
      try { return await execute(); }
      finally { await release(); }
    }
    return this.controller(browser).screenshots.run(this.limits.maxConcurrentScreenshots, this.request(), execute);
  }

  async close(workspace) {
    workspace.closing ??= (async () => {
      workspace.abort.abort();
      await Promise.allSettled([...workspace.active]);
      await this.releaseWorkspace(workspace);
      await this.onWorkspaceClosed?.(workspace);
      workspace.assist?.close();
      for (const lifecycle of workspace.tabAssists.values()) lifecycle.close();
      workspace.tabAssists.clear();
      workspace.libraryRequests?.clear();
      for (const [item, owner] of this.#detachedDownloads) if (owner.workspace === workspace) this.#detachedDownloads.delete(item);
      for (const ref of workspace.aliases.values()) this.#references.delete(ref);
      workspace.aliases.clear();
      workspace.sessions.delete(workspace.name);
      const principals = this.#connections.get(workspace.connectionId);
      if (!workspace.sessions.size) principals?.delete(workspace.principal);
      if (!principals?.size) this.#connections.delete(workspace.connectionId);
      this.#wake(workspace);
    })().catch(error => {
      workspace.closing = null;
      throw error;
    });
    return workspace.closing;
  }

  async sweep() {
    const closing = [];
    for (const principals of this.#connections.values()) {
      for (const sessions of principals.values()) {
        for (const workspace of sessions.values()) {
          if (workspace.abort.signal.aborted) { closing.push(this.close(workspace)); continue; }
          if (!workspace.named || workspace.active.size || this.#pinned(workspace)) continue;
          let idle = 0;
          const now = this.now();
          let pinned = false;
          for (const { tab } of workspace.tabs) {
            if (!tab || tab.closed) continue;
            const duration = tab.browser.kept || tab.browser.source !== 'agent'
              ? tab.browser.headless ? 600000 : 7200000 : this.limits.browserSessionIdleMs;
            idle = Math.max(idle, duration);
            if (tab.downloads?.some(item => item.state === 'inProgress' && now - (item.progressAt ?? 0) < Math.max(this.limits.browserSessionIdleMs, 1800000))) pinned = true;
          }
          if (!pinned && now - workspace.lastUsed >= (idle || this.limits.browserSessionIdleMs)) closing.push(this.close(workspace));
        }
      }
    }
    await Promise.allSettled(closing);
  }

  async closeConnection({ connectionId, principal }) {
    for (const waiter of this.#waiting) {
      if (waiter.connectionId === connectionId && waiter.principal === principal) waiter.cancel.abort();
    }
    const principals = this.#connections.get(connectionId);
    const sessions = principals?.get(principal);
    await Promise.allSettled([...sessions?.values() ?? []].map(workspace => this.close(workspace)));
    const aliases = this.#browserAliases.get(connectionId);
    for (const alias of aliases?.get(principal)?.values() ?? []) this.#browserReferences.delete(alias);
    aliases?.delete(principal);
    if (!aliases?.size) this.#browserAliases.delete(connectionId);
  }

  cancelActive(controllers, reason) {
    if (!controllers) for (const waiter of this.#waiting) {
      if (!waiter.discovery || reason?.code !== 'COMPUTER_USE_STOPPED_BY_USER') waiter.cancel.abort(reason);
    }
    for (const principals of this.#connections.values()) {
      for (const sessions of principals.values()) {
        for (const workspace of sessions.values()) {
          for (const call of workspace.calls) {
            // A global user stop interrupts actions, but the workspace's
            // read-only tab list must remain available like desktop discovery.
            // Individual cancellations, workspace close and errors still abort.
            if (!controllers && call.discovery && reason?.code === 'COMPUTER_USE_STOPPED_BY_USER') continue;
            if (!controllers || [...call.admitted.keys()].some(controller => controllers.has(controller))) call.cancel.abort(reason);
          }
        }
      }
    }
  }

  async shutdown() {
    for (const waiter of this.#waiting) waiter.cancel.abort();
    const closing = [];
    for (const principals of this.#connections.values()) {
      for (const sessions of principals.values()) {
        for (const workspace of sessions.values()) closing.push(this.close(workspace));
      }
    }
    await Promise.allSettled(closing);
    this.#browserAliases.clear();
    this.#browserReferences.clear();
  }
}
