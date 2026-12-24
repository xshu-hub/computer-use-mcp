// The browser can still be running an older worker and its cached translations
// after the companion replaced an unpacked extension with newer files.
globalThis.wcuPopupUpdate = (() => {
  const original = ['debugger', 'nativeMessaging', 'storage', 'tabs'];
  const required = [...original, 'alarms', 'sidePanel', 'tabGroups'];
  const optional = ['bookmarks', 'contextMenus', 'downloads', 'history', 'sessions', 'topSites'];
  const sameSet = (list = [], wanted) => Array.isArray(list) && list.length === wanted.length && wanted.every(name => list.includes(name));
  function oldManifest(manifest) {
    return manifest?.version === '0.1.1' && manifest.manifest_version === 3 && sameSet(manifest.permissions, original) &&
      !manifest.side_panel && !manifest.optional_permissions?.length && !manifest.host_permissions?.length && !manifest.optional_host_permissions?.length;
  }
  const versions = ['0.1.1', '0.1.2', '0.1.3', '0.1.4', '0.1.5', '0.1.6', '0.1.7'];
  function compatibleStagedVersion(beforeVersion, afterVersion) {
    const before = versions.indexOf(beforeVersion);
    return before >= 0 && versions.indexOf(afterVersion) >= before;
  }
  function stagedManifest(before, after) {
    return after?.manifest_version === 3 && compatibleStagedVersion(before?.version, after.version) && after.key === before.key &&
      after.background?.service_worker === 'sw.js' && after.action?.default_popup === 'popup.html' &&
      after.side_panel?.default_path === 'library.html' && sameSet(after.permissions, required) &&
      sameSet(after.optional_permissions, optional) && !after.host_permissions?.length && !after.optional_host_permissions?.length;
  }
  // Include the disclosure in the popup script. The running extension still
  // has the old i18n catalogue, where these strings do not exist.
  const labels = {
    en: ['Extension update ready', 'Applying the update enables tab groups, the browser side panel and background reconnection. Bookmarks, history, recently closed tabs, top sites and downloads still need separate permission when used.', 'Apply extension update', 'Later', 'AI is using this browser. Apply the update when the task finishes.', 'Open the extension menu again to check the update.', 'Reload the Computer Use MCP extension to apply this update. No new browser permissions are required.'],
    zh: ['扩展更新已就绪', '应用后将启用标签分组、浏览器侧栏和后台重连。书签、历史记录、最近关闭的标签页、常用网站和下载记录，仍在使用时单独请求权限。', '应用扩展更新', '稍后', 'AI 正在操作浏览器。请等当前任务结束后再应用更新。', '请重新打开扩展菜单，再检查更新。', '重新加载 Computer Use MCP 扩展即可应用更新，无需新增浏览器权限。'],
  };
  async function check(api, view, readManifest) {
    const loaded = api.runtime.getManifest();
    // A browser restart may already have registered the seven permissions
    // while its persistent service-worker registration still serves old code.
    if (!versions.includes(loaded?.version) || (!oldManifest(loaded) && !stagedManifest(loaded, loaded)) || api.extension.inIncognitoContext ||
        !api.extension.getViews({ type: 'popup' }).includes(view)) return null;
    const self = await api.management.getSelf();
    if (!self || self.id !== api.runtime.id || self.installType !== 'development' || self.version !== loaded.version) return null;
    const onDisk = await readManifest();
    if (!stagedManifest(loaded, onDisk)) return null;
    let capability;
    try { capability = await api.runtime.sendMessage({ type: 'library-pending' }); }
    catch (error) {
      // Chromium versions differ on an unanswered message. A missing or
      // disconnected service worker is not proof that the old worker is running.
      if (!/message port closed before a response was received/i.test(String(error))) return null;
    }
    const capabilityValid = typeof capability?.pending === 'boolean';
    if (capability != null && !capabilityValid) return null;
    const state = await api.runtime.sendMessage({ type: 'status' });
    if (!compatibleStagedVersion(state?.version, onDisk.version) || typeof state.allowed !== 'boolean' ||
        !['off', 'waiting', 'connected', 'working', 'paused'].includes(state.state) || !Array.isArray(state.tabs) ||
        (state.state === 'paused') !== !state.allowed) return null;
    // A cached worker may see the newer manifest version before its own code
    // reloads. Only the updated worker advertises the operation policy.
    if (state.tabPolicy !== undefined && state.tabPolicy !== 2) return null;
    if (state.version === onDisk.version && capabilityValid &&
        (onDisk.version !== '0.1.7' || state.localFeedback === 1) &&
        (!['0.1.6', '0.1.7'].includes(onDisk.version) || (typeof state.scope?.mode === 'string' && state.tableRead === 1 &&
          state.tableRowParts === 1 && state.stableTaskGroups === 1 && state.visualFeedback === 1)) &&
        (['0.1.1', '0.1.2'].includes(onDisk.version) || state.tabPolicy === 2)) return 'current';
    const access = await api.runtime.sendMessage({ type: 'tab-access-status' });
    if (typeof access?.pending !== 'boolean') return null;
    if (Object.hasOwn(state, 'recording')) {
      const record = await api.runtime.sendMessage({ type: 'record-access-status' });
      if (typeof record?.pending !== 'boolean') return null;
      if (record.pending) return 'busy';
    }
    return access.pending || capability?.pending || state.state === 'working' || state.tabs.length || Boolean(state.recording) ? 'busy' : 'idle';
  }
  function install(api, view, doc, readManifest) {
    const section = doc.getElementById('extension-update'), hint = doc.getElementById('update-state');
    const apply = doc.getElementById('apply-extension-update'), later = doc.getElementById('defer-extension-update');
    const [title, disclosure, action, defer, busy, retry, reloadDisclosure] = labels[/^zh\b/i.test(api.i18n.getUILanguage()) ? 'zh' : 'en'];
    doc.getElementById('update-title').textContent = title;
    const isCodeOnlyReload = !oldManifest(api.runtime.getManifest());
    doc.getElementById('update-permissions').textContent = isCodeOnlyReload ? reloadDisclosure : disclosure;
    apply.textContent = action; later.textContent = defer;
    let sequence = 0, dismissed = false, applying = false, current = false;
    async function refresh() {
      if (dismissed || applying || current) return;
      const seq = ++sequence;
      apply.disabled = true;
      const state = await check(api, view, readManifest).catch(() => null);
      if (seq !== sequence || dismissed || applying) return;
      current = state === 'current';
      section.hidden = state !== 'idle' && state !== 'busy'; apply.disabled = state !== 'idle';
      doc.getElementById('library-controls').hidden = !section.hidden || oldManifest(api.runtime.getManifest());
      hint.textContent = state === 'busy' ? busy : '';
    }
    later.addEventListener('click', event => {
      if (!event.isTrusted) return;
      dismissed = true; ++sequence; section.hidden = true;
    });
    apply.addEventListener('click', async event => {
      if (!event.isTrusted || dismissed || applying || section.hidden || apply.disabled || doc.visibilityState !== 'visible') return;
      applying = true; apply.disabled = true;
      const seq = ++sequence;
      try {
        const state = await check(api, view, readManifest);
        if (seq !== sequence || dismissed || doc.visibilityState !== 'visible') return;
        if (state === 'idle') { api.runtime.reload(); return; }
        hint.textContent = state === 'busy' ? busy : retry;
      } catch { hint.textContent = retry; }
      finally { applying = false; if (seq !== sequence && !dismissed) void refresh(); }
    });
    api.runtime.onMessage.addListener(message => {
      if (message?.type === 'changed') {
        if (applying) ++sequence;
        void refresh();
      }
    });
    void refresh();
  }
  return { oldManifest, install };
})();
