// A desktop command cannot grant itself access to an existing browser tab.
// Only the toolbar popup can change the scope. Individual tab and origin
// grants are connection-local. Recording always requires separate consent.
globalThis.wcuTabAccess = (() => {
  const owned = new Set();
  const granted = new Map();
  const pending = new Map();
  const sites = new Set();
  let mode = 'tab', revision = 0, saving = false;
  const allPages = () => mode === 'session' || mode === 'always';
  const permitted = (id, origin) => allPages() || (mode === 'site' ? sites.has(origin) : granted.get(id) === origin);
  // Separate demonstration-recording consent (never implies normal tab control).
  const recordGranted = new Map(); // tabId -> { origin, epoch, recordingId }
  const recordPending = new Map(); // tabId -> { origin, requestId, expires, recordingId }
  const popup = chrome.runtime.getURL('popup.html');
  const requestLifetime = 5 * 60 * 1000;
  let epoch = 0;
  const newTabBlank = /^about:blank(?:#wcu-create-[a-f0-9-]{36})?$/;
  let revoke = () => {};
  let revokeRecordCb = () => {};

  function notify() {
    chrome.runtime.sendMessage({ type: 'changed' }).catch(() => {});
  }

  function site(url) {
    try {
      const target = new URL(url);
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
      if (target.hostname === 'chromewebstore.google.com' ||
          (target.hostname === 'chrome.google.com' && target.pathname.startsWith('/webstore')) ||
          (target.hostname === 'microsoftedge.microsoft.com' && target.pathname.startsWith('/addons'))) return null;
      return target.origin;
    } catch { return null; }
  }

  function issued(tab) {
    const origin = site(tab.url);
    // Chrome can announce a navigation before the displayed document changes.
    if (!origin || tab.incognito || (tab.pendingUrl && site(tab.pendingUrl) !== origin)) return null;
    return origin;
  }

  function clearRecord(tabId) {
    const had = recordGranted.has(tabId) || recordPending.has(tabId);
    recordGranted.delete(tabId);
    recordPending.delete(tabId);
    return had;
  }

  function closed(tabId) {
    owned.delete(tabId);
    granted.delete(tabId);
    pending.delete(tabId);
    clearRecord(tabId);
  }

  function ownedTabReady(tab) {
    if (!owned.has(tab.id)) return false;
    if (issued(tab)) return true;
    return !tab.incognito && newTabBlank.test(tab.url) &&
      (!tab.pendingUrl || newTabBlank.test(tab.pendingUrl));
  }

  async function requireTab(tabId) {
    const generation = revision;
    const tab = await chrome.tabs.get(tabId);
    if (generation !== revision) throw new Error('Browser access changed. Start a new request.');
    const origin = issued(tab);
    if (ownedTabReady(tab)) return;
    if (!origin) throw new Error('Browser automation cannot operate this browser page.');
    if (permitted(tabId, origin)) {
      // Track active personal tabs so changing scope also detaches their sessions.
      granted.set(tabId, origin);
      return;
    }
    const entry = pending.get(tabId);
    if (!entry || entry.origin !== origin || entry.expires <= Date.now()) {
      pending.set(tabId, { origin, requestId: crypto.randomUUID(), expires: Date.now() + requestLifetime });
      notify();
    }
    const hint = chrome.i18n.getMessage('tab_approval_hint', [
      chrome.i18n.getMessage('name'), chrome.i18n.getMessage(mode === 'site' ? 'popup_allow_site' : 'popup_allow_tab')
    ]);
    throw new Error('TAB_APPROVAL_REQUIRED: ' + hint);
  }

  // Separate consent for single-tab workflow demonstration recording.
  // Never grants or reads normal tab control permission; each popup approval
  // is bound to one recordingId + origin + epoch and consumed at most once.
  async function requireRecordTab(tabId, recordingId = '') {
    const generation = epoch;
    const recId = String(recordingId || '');
    if (!recId) throw new Error('INVALID_ARGUMENTS: recordingId is required.');
    const tab = await chrome.tabs.get(tabId);
    if (generation !== epoch) throw new Error('Browser access changed. Start a new request.');
    const origin = issued(tab);
    if (!origin) throw new Error('Browser automation can only record normal http(s) web pages.');
    const grant = recordGranted.get(tabId);
    if (grant && grant.expires <= Date.now()) recordGranted.delete(tabId);
    const liveGrant = recordGranted.get(tabId);
    if (liveGrant && !liveGrant.active && liveGrant.origin === origin && liveGrant.epoch === generation && liveGrant.recordingId === recId) {
      liveGrant.active = true;
      return { origin, epoch: generation };
    }
    const entry = recordPending.get(tabId);
    if (!entry || entry.origin !== origin || entry.recordingId !== recId || entry.expires <= Date.now()) {
      recordPending.set(tabId, { origin, requestId: crypto.randomUUID(), expires: Date.now() + requestLifetime, recordingId: recId });
      notify();
    }
    const hint = chrome.i18n.getMessage('record_approval_hint', [
      chrome.i18n.getMessage('name'), chrome.i18n.getMessage('popup_allow_record')
    ]);
    throw new Error('RECORD_APPROVAL_REQUIRED: ' + hint);
  }

  function hasRecordGrant(tabId, origin, recordingId = '') {
    const grant = recordGranted.get(tabId);
    if (!grant || grant.epoch !== epoch) return false;
    if (origin && grant.origin !== origin) return false;
    if (recordingId && grant.recordingId !== recordingId) return false;
    if (!grant.active && grant.expires <= Date.now()) return false;
    return true;
  }

  function revokeRecord(tabId) {
    if (clearRecord(tabId)) notify();
  }

  async function verifyPopupSender(sender) {
    if (sender.id !== chrome.runtime.id || sender.url !== popup || sender.tab) return false;
    const filter = { documentUrls: [popup] };
    if (sender.documentId) filter.documentIds = [sender.documentId];
    const contexts = await chrome.runtime.getContexts(filter);
    return contexts.length === 1 && contexts[0].contextType === 'POPUP' && !contexts[0].incognito;
  }

  function restore(value) {
    mode = value === 'always' || value === 'site' ? value : 'tab';
  }

  async function changeScope(request, sender, connected) {
    const next = request.mode;
    if (!['tab', 'site', 'session', 'always'].includes(next) || !await verifyPopupSender(sender) ||
        saving || request.revision !== revision || (next === 'session' && !connected())) return false;
    if (next === mode) return true;
    saving = true;
    try {
      // Never serialize a connection grant or an origin. A stale connection
      // cannot inherit a session grant while the storage write is in flight.
      await chrome.storage.local.set({ tabScope: next === 'session' ? 'tab' : next });
      if (next === 'session' && (request.revision !== revision || !connected())) {
        restore('tab');
        clearGrants();
        return false;
      }
      mode = next;
      clearGrants();
      return true;
    } finally {
      saving = false;
      notify();
    }
  }

  function clearGrants() {
    revision++;
    sites.clear();
    for (const id of granted.keys()) revoke(id);
    granted.clear();
    // An outstanding tab approval must never silently become a site approval.
    if (allPages()) pending.clear();
    else for (const entry of pending.values()) entry.requestId = crypto.randomUUID();
  }

  async function popupAccess(request, sender) {
    const generation = revision;
    if (request.type === 'tab-access-allow') {
      if (!(await verifyPopupSender(sender))) return { pending: false, allowed: false };
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const origin = tab && issued(tab);
    if (!origin || generation !== revision) return { pending: false, allowed: false };
    if (pending.get(tab.id)?.expires <= Date.now()) pending.delete(tab.id);
    const entry = pending.get(tab.id);
    if (request.type === 'tab-access-allow') {
      if (!entry || entry.requestId !== request.requestId || entry.origin !== origin)
        return { pending: false, allowed: false };
      if (mode === 'site') {
        sites.add(origin);
        for (const [id, item] of pending) if (item.origin === origin) pending.delete(id);
      } else {
        pending.delete(tab.id);
        granted.set(tab.id, origin);
      }
      notify();
      return { pending: false, allowed: true };
    }
    if (entry?.origin === origin)
      return { pending: true, allowed: false, requestId: entry.requestId, origin, mode };
    return { pending: false, allowed: owned.has(tab.id) || permitted(tab.id, origin) };
  }

  async function popupRecordAccess(request, sender) {
    const generation = epoch;
    if (request.type === 'record-access-allow') {
      if (!(await verifyPopupSender(sender))) return { pending: false, allowed: false };
    }
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const origin = tab && issued(tab);
    if (!origin || generation !== epoch) return { pending: false, allowed: false };
    if (recordPending.get(tab.id)?.expires <= Date.now()) recordPending.delete(tab.id);
    const entry = recordPending.get(tab.id);
    if (request.type === 'record-access-allow') {
      if (!entry || entry.requestId !== request.requestId || entry.origin !== origin)
        return { pending: false, allowed: false };
      recordPending.delete(tab.id);
      recordGranted.set(tab.id, {
        origin,
        epoch: generation,
        recordingId: entry.recordingId,
        expires: Date.now() + requestLifetime,
        active: false
      });
      notify();
      return { pending: false, allowed: true };
    }
    if (entry?.origin === origin)
      return { pending: true, allowed: false, requestId: entry.requestId, origin };
    return { pending: false, allowed: hasRecordGrant(tab.id, origin) };
  }

  chrome.runtime.onMessage.addListener((request, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.url !== popup) return;
    if (['tab-access-status', 'tab-access-allow'].includes(request?.type)) {
      popupAccess(request, sender).then(reply, () => reply({ pending: false, allowed: false }));
      return true;
    }
    if (['record-access-status', 'record-access-allow'].includes(request?.type)) {
      popupRecordAccess(request, sender).then(reply, () => reply({ pending: false, allowed: false }));
      return true;
    }
  });

  chrome.tabs.onUpdated.addListener((id, change, tab) => {
    const url = change.url || tab.pendingUrl;
    if (!url) return;
    const origin = site(url);
    let changed = false;
    if ((granted.has(id) && (!origin || !permitted(id, origin))) ||
        (pending.has(id) && pending.get(id).origin !== origin) ||
        (owned.has(id) && !origin && !newTabBlank.test(url))) {
      owned.delete(id);
      granted.delete(id);
      pending.delete(id);
      revoke(id);
      changed = true;
    }
    if ((recordGranted.has(id) && recordGranted.get(id).origin !== origin) ||
        (recordPending.has(id) && recordPending.get(id).origin !== origin)) {
      clearRecord(id);
      revokeRecordCb(id, 'cross_origin');
      changed = true;
    }
    if (changed) notify();
  });
  chrome.tabs.onRemoved.addListener((id) => {
    const hadRec = clearRecord(id);
    closed(id);
    if (hadRec) revokeRecordCb(id, 'tab_closed');
  });

  return Object.freeze({
    restore, changeScope, scope: () => ({ mode, revision }),
    requireTab, requireRecordTab, hasRecordGrant, revokeRecord, ownedTabReady, closed, site,
    created: id => owned.add(id),
    onRevoke: callback => { revoke = callback; },
    onRecordRevoke: callback => { revokeRecordCb = callback; },
    reset() {
      epoch++;
      revision++;
      if (mode === 'session') mode = 'tab';
      sites.clear();
      owned.clear(); granted.clear(); pending.clear();
      recordGranted.clear(); recordPending.clear();
      notify();
    }
  });
})();
