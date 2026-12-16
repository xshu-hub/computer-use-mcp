// This function is embedded in the authenticated local UI. Keep it self-contained.
// Server data goes through textContent/value, including labels and workflow steps.
export function renderLibrary({ main, tab, title, api, t, locale }) {
  const route = '/api/' + (tab === 'signins' ? 'browser/signins' : tab);
  const element = (tag, text, cls) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
  };
  const root = element('section', undefined, 'card library');
  root.dataset.library = tab;
  const header = element('div', undefined, 'library-bar');
  const intro = { workflows: 'libraryWorkflowsIntro', notes: 'libraryNotesIntro', signins: 'libraryProfilesIntro' };
  const message = element('p', '', 'library-status');
  message.setAttribute('role', 'status');
  const controls = element('div', undefined, 'library-controls');
  const list = element('div', undefined, 'library-list');
  let busy = false, appKey;
  const status = (key, style = '') => {
    message.className = 'library-status ' + style;
    message.textContent = key ? t(key) : '';
  };
  async function request(body) {
    const response = await api(route, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    const { data, status } = response;
    if (status !== 200 || !data || data.ok === false || data.error) {
      throw Object.assign(new Error(), { code: data?.error || data?.reason, status });
    }
    return data;
  }
  function report(error) {
    const key = error.status === 409 || /CONFLICT|REVISION/.test(error.code) ? 'libraryConflict'
      : error.code === 'inUse' ? 'signInStoredInUse'
      : error.code === 'busy' ? 'signInStoredBusy'
      : /CONFIRMATION|DELETE_TOKEN/.test(error.code) ? 'libraryConfirmExpired'
      : error.code === 'INVALID_ARGUMENTS' ? 'libraryInvalid' : 'libraryFailure';
    status(key, 'err');
    message.setAttribute('tabindex', '-1');
    message.focus();
  }
  async function run(action) {
    if (!root.isConnected || busy) return;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    const locked = [...root.querySelectorAll('button:enabled,input:enabled,select:enabled,textarea:enabled')];
    for (const field of locked) field.disabled = true;
    status('libraryBusy');
    try {
      await action();
    } catch (error) { report(error); }
    finally {
      for (const field of locked) field.disabled = false;
      busy = false;
      root.setAttribute('aria-busy', 'false');
    }
  }
  function button(action, key, handler, cls) {
    const btn = element('button', t(key), cls);
    btn.type = 'button';
    btn.dataset.action = action;
    btn.onclick = () => run(handler);
    return btn;
  }
  const field = (key, control) => {
    const label = element('label', t(key), 'library-field');
    label.append(control);
    return label;
  };
  const badge = (key, cls = '') => element('span', t(key), 'pill ' + cls);
  const row = (name, meta) => {
    const card = element('article', undefined, 'library-item');
    const head = element('div', undefined, 'library-bar');
    const heading = element('h3', name);
    head.append(heading);
    const actions = element('div', undefined, 'row-actions');
    const detail = element('div', undefined, 'library-detail');
    card.append(head);
    if (meta) card.append(element('div', meta, 'library-meta'));
    card.append(actions, detail);
    list.append(card);
    return { card, head, actions, detail };
  };
  function confirmChange(prompt, target, confirmKey) {
    const dialog = element('dialog', undefined, 'library-dialog');
    const question = element('h3', prompt);
    dialog.setAttribute('aria-labelledby', 'library-question');
    question.id = 'library-question';
    const actions = element('div', undefined, 'row-actions');
    const cancel = element('button', t('workflowAliasCancel'));
    const confirm = element('button', t(confirmKey), 'danger');
    cancel.dataset.action = 'cancel';
    cancel.autofocus = true;
    confirm.dataset.action = 'confirm';
    actions.append(cancel, confirm);
    dialog.append(question, element('p', target), actions);
    root.append(dialog);
    return new Promise(resolve => {
      // A background tab can defer the dialog's close event until the next
      // rendered frame. Settle button clicks directly and treat Esc as cancel.
      function finish(accepted) {
        dialog.close();
        dialog.remove();
        resolve(accepted);
      }
      cancel.onclick = () => finish(false);
      confirm.onclick = () => finish(true);
      dialog.oncancel = event => { event.preventDefault(); finish(false); };
      dialog.showModal();
    });
  }
  async function mutate(payload, success = 'librarySuccess') {
    await request(payload);
    await refresh(success);
  }
  async function remove(ref, text, prompt) {
    const clear = tab === 'signins';
    const { token } = await request({ ...ref, op: clear ? 'prepare-clear' : 'prepare-delete' });
    if (!token || !root.isConnected) throw new Error();
    const ok = await confirmChange(prompt, text, clear ? 'signInStoredConfirm' : 'workflowDeleteConfirm');
    if (!ok || !root.isConnected) { status(''); return; }
    await mutate({ ...ref, op: clear ? 'clear' : 'delete', token }, 'libraryRemoved');
  }
  function editable(item, ref, off, prompt, load) {
    const { head, actions, detail } = item;
    head.append(badge(off ? 'workflowDisabledTag' : 'libraryOn', off ? '' : 'on'));
    const edit = button('show', 'libraryShow', async () => {
      if (detail.childElementCount) {
        detail.replaceChildren();
        edit.textContent = t('libraryShow');
        edit.setAttribute('aria-expanded', 'false');
      } else {
        const editor = await load();
        detail.replaceChildren(editor);
        edit.textContent = t('libraryHide');
        edit.setAttribute('aria-expanded', 'true');
        editor.querySelector('input,textarea')?.focus();
      }
      status('');
    });
    edit.setAttribute('aria-expanded', 'false');
    const op = off ? 'enable' : 'disable';
    actions.append(edit, button(op, off ? 'workflowEnable' : 'workflowDisable', () => mutate({ ...ref, op })),
      button('delete', 'workflowDelete', () => remove(ref, item.head.firstChild.textContent, t(prompt)), 'danger'));
  }
  function editorFor(ref, record, isWorkflow) {
    if (ref.revision !== record.revision || (isWorkflow && ref.digest !== record.digest)) {
      throw Object.assign(new Error(), { status: 409 });
    }
    const form = element('form');
    const text = element('textarea');
    text.name = isWorkflow ? 'description' : 'text';
    text.maxLength = isWorkflow ? 500 : 200;
    text.required = !isWorkflow;
    text.value = isWorkflow ? record.description ?? '' : record.text;
    form.append(field(isWorkflow ? 'libraryDescription' : 'libraryNoteText', text));
    const input = element(isWorkflow ? 'input' : 'select');
    if (isWorkflow) {
      input.type = 'text';
      input.name = 'aliases';
      input.value = record.aliases.join(', ');
      input.placeholder = t('workflowAliasPlaceholder');
      form.append(field('workflowEditAlias', input));
      if (record.needsRecheck) {
        form.append(element('p', t('libraryReviewHelp'), 'library-meta'));
        if (record.lastFailureReason) form.append(element('strong', t('libraryLastFailure')), element('p', record.lastFailureReason));
      }
      const steps = element('ol');
      for (const step of record.steps) {
        const operation = step.type ?? step.action;
        const label = { navigate: 'libraryNavigate', expect: 'libraryVerify', expectText: 'libraryVerify',
          manual: 'libraryManualStep', fill: 'tool_set_value', setValue: 'tool_set_value' }[operation] ?? 'tool_' + operation;
        const target = [step.textHint, step.urlTemplate, step.selector, step.label].find(value => typeof value === 'string' && value);
        const summary = t(label) === label ? operation : t(label);
        steps.append(element('li', [summary, target].filter(Boolean).join(' · ')));
      }
      const details = element('details');
      details.append(element('summary', t('libraryStepDetails')), element('pre', JSON.stringify(record.steps, null, 2)));
      form.append(element('strong', t('libraryStepList')), steps, details);
    } else {
      input.name = 'kind';
      input.add(new Option(t('libraryNoteDo'), 'do'));
      input.add(new Option(t('noteAvoid'), 'avoid'));
      input.value = record.kind;
      form.append(field('libraryNoteKind', input));
    }
    const save = element('button', t('workflowAliasSave'), 'primary');
    save.type = 'submit';
    save.dataset.action = 'save';
    form.onsubmit = event => {
      event.preventDefault();
      run(async () => {
        const patch = isWorkflow ? { description: text.value.trim(),
          aliases: input.value.split(/[,，]/).map(v => v.trim()).filter(Boolean) }
          : { text: text.value.trim(), kind: input.value };
        if (isWorkflow && (patch.aliases.length > 12 || patch.aliases.some(v => [...v].length > 40))) {
          status('workflowAliasError', 'err');
          return;
        }
        if (!isWorkflow && !patch.text) { status('libraryInvalid', 'err'); return; }
        await mutate({ ...ref, op: 'edit', ...patch });
      });
    };
    const actions = element('div', undefined, 'row-actions');
    actions.append(save);
    if (isWorkflow && record.needsRecheck) {
      actions.append(button('recheck', 'workflowMarkChecked', () => mutate({ ...ref, op: 'recheck' })));
    }
    form.append(actions);
    return form;
  }
  function renderWorkflows(data) {
    if (data.skipped) controls.append(element('p', t('librarySkipped', { count: data.skipped }), 'library-meta'));
    if (!data.workflows.length) list.append(element('p', t('libraryEmptyWorkflows')));
    for (const { name, revision, digest, ...wf } of data.workflows) {
      const ref = { name, revision, digest };
      const target = wf.appLabel || wf.origin || t(wf.version === 2 ? 'workflowBrowserTarget' : 'workflowDesktopTarget');
      const item = row(name, target + ' · ' + t('workflowSteps', { steps: wf.stepCount }));
      if (wf.needsRecheck) item.head.append(badge('workflowRecheckTag', 'warn'));
      if (wf.risky || wf.hasRiskySteps) item.head.append(badge('libraryRisky', 'warn'));
      if (wf.hasManualBarriers) item.head.append(badge('libraryManual'));
      if (wf.description) item.card.insertBefore(element('p', wf.description), item.actions);
      if (wf.aliases?.length) item.card.insertBefore(element('p', t('workflowAliasesLabel', { aliases: wf.aliases.join(', ') }), 'library-meta'), item.actions);
      editable(item, ref, wf.disabled, 'workflowDeletePrompt', async () =>
        editorFor(ref, (await request({ op: 'show', name })).workflow, true));
    }
  }
  function renderNotes({ apps }) {
    const selector = element('select');
    selector.name = 'appKey';
    for (const app of apps) selector.add(new Option((app.label || app.key) + ' (' + app.notes.length + ')', app.key));
    if (!apps.some(app => app.key === appKey)) appKey = apps[0]?.key;
    if (apps.length) {
      selector.value = appKey;
      selector.onchange = () => { appKey = selector.value; status(''); showNotes(); };
      controls.append(field('libraryApplication', selector));
    }
    function showNotes() {
      list.replaceChildren();
      const notes = apps.find(app => app.key === appKey)?.notes ?? [];
      if (!notes.length) list.append(element('p', t(apps.length ? 'libraryEmptyNotes' : 'learnedNone')));
      for (const note of notes) {
        const ref = { appKey, id: note.id, revision: note.revision };
        const item = row(note.text, t('noteStats', { shown: note.shown ?? 0, wins: note.wins ?? 0 }));
        item.head.append(badge(note.kind === 'avoid' ? 'noteAvoid' : 'libraryNoteDo'));
        editable(item, ref, note.off, 'libraryNoteDelete', async () =>
          editorFor(ref, await request({ ...ref, op: 'show' }), false));
      }
    }
    showNotes();
  }
  function renderProfiles(data) {
    const { profiles } = data;
    if (!profiles.length) { list.append(element('p', t('signInStoredEmpty'))); return; }
    if (!data.enabled) controls.append(element('p', t('signInLeftoverHint'), 'library-meta'));
    controls.append(button('clear-all', 'signInStoredClearAll', () =>
      remove({ all: true, revision: data.revision }, profiles.map(p => p.id).join(', '),
        t('signInConfirmEveryPrompt', { count: profiles.length })), 'danger'));
    for (const profile of profiles) {
      const { id, revision, active, browser, lastUsedAt } = profile;
      const name = profile.kind === 'allowlist-shared'
        ? [t('signInStoredSharedLabel'), ...(profile.sites || [])].join(' · ')
        : profile.site || t(profile.kind === 'all' ? 'signInStoredAllLabel' : 'signInStoredUnknownSite');
      const label = browser + ' · ' + name;
      const meta = t('libraryLastUsed', { time: new Date(lastUsedAt).toLocaleString(locale) });
      const item = row(label, meta + ' · ' + id);
      if (active) item.head.append(badge('libraryActive', 'warn'));
      item.actions.append(button('clear', 'signInStoredClear', () =>
        remove({ id, revision }, id, t('signInConfirmSinglePrompt', { target: label })), 'danger'));
    }
  }
  async function refresh(success) {
    const data = await request();
    if (!root.isConnected) return;
    controls.replaceChildren();
    list.replaceChildren();
    if (tab === 'workflows') renderWorkflows(data);
    if (tab === 'notes') renderNotes(data);
    if (tab === 'signins') renderProfiles(data);
    status(success, 'ok');
  }
  header.append(element('h2', title), button('refresh', 'signInStoredRefresh', () => refresh()));
  root.append(header, element('p', t(intro[tab]), 'library-meta'), controls, message, list);
  main.append(root);
  run(() => refresh());
}
