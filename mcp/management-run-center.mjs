export const runCenterStyles = `
.run-center{overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.run-center .run-toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:18px 0 10px}
.run-toolbar cu-picker{width:auto;min-width:min(190px,100%);max-width:100%}
.run-toolbar cu-button.danger{margin-left:auto}
.run-center .run-note{font-size:13px;color:var(--muted);margin-top:8px}
.run-center .run-note:empty,.run-center .library-status:empty{display:none}
.run-center .run-warning{color:#85480c;background:#fff6e8;padding:9px 12px;border-radius:8px;margin-top:12px}
.run-center .run-info{color:#125795;background:#eff7ff;padding:9px 12px;border-radius:8px;margin-top:12px}
.run-center .run-empty{padding:36px 18px;text-align:center;margin:20px 0 0;border:1px dashed #c4d5e9;border-radius:12px;color:var(--muted)}
.run-center .run-card{padding:18px 0;border-top:1px solid var(--line)}
.run-center .run-card:last-child{padding-bottom:0}
.run-preview{overflow:auto;max-width:100%;margin-top:8px}
.run-preview table{border-collapse:collapse;font-size:13px;width:100%}
.run-preview th,.run-preview td{padding:7px;text-align:left;min-width:7em;vertical-align:top;border-bottom:1px solid var(--line);unicode-bidi:plaintext}
.run-center .run-caption{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.run-center .run-caption h3{flex:0 1 auto}
.run-center .run-caption time{margin-left:auto;font-size:12px;color:var(--muted)}
.run-center .pill.running{color:#0c5eae;background:var(--soft)}
.run-center .pill.failed{background:#fff0f3;color:var(--danger)}
.run-center .pill.done{color:#006348;background:#e2f7ed}
.run-center .run-current{margin-top:12px;font-size:15px}
.run-center .run-current strong{color:var(--accent);margin-inline-end:10px}
.run-center .run-strip{display:flex;gap:3px;height:5px;margin:10px 0 6px}
.run-center .run-strip span{background:#a3afc0;border-radius:4px;flex:1}
.run-center .run-strip .running{background:var(--blue)}
.run-center .run-strip .done{background:#1a997c}
.run-center .run-strip .failed{background:#d74a61}
.run-center .run-trace{display:block;margin-top:4px}
.run-center .run-trace ol{list-style:none;margin:6px 0 0 7px;padding:0;border-left:1px solid #ccdbed}
.run-center .run-trace li{padding:5px 8px 10px 20px;position:relative}
.run-center .run-trace li:before{position:absolute;content:'';width:8px;height:8px;top:12px;left:-5px;background:white;box-shadow:0 0 0 1px #b3c8e1;border-radius:50%}
.run-center .run-trace .pill{margin-inline-end:8px}
.run-center .run-trace .run-note{margin-top:3px}
.run-center .run-meta{font:12px/1.6 ui-monospace,Consolas,monospace;color:var(--muted)}
@media(max-width:680px){.run-toolbar cu-button.danger,.run-center .run-caption time{margin-left:0}.run-center .run-caption time{width:100%}}
`;

// Embedded in the authenticated local document. No event text becomes markup.
export function renderRunCenter({ main, api, node, t, locale }) {
  const card = node('section', 'card library run-center run-timeline');
  const heading = node('div', 'library-bar');
  const actions = node('div', 'library-bar');
  const refresh = node('cu-button', 'link', t('signInStoredRefresh'));
  const auto = node('cu-switch');
  auto.checked = true;
  auto.setAttribute('aria-label', t('runAuto'));
  actions.append(node('span', 'library-meta', t('runAuto')), auto, refresh);
  heading.append(node('h2', '', t('runTimelineTitle')), actions);
  const toolbar = node('div', 'run-toolbar');
  const picker = node('cu-picker');
  picker.setAttribute('aria-label', t('runSession'));
  picker.add(t('runAll'), '');
  const inspect = node('cu-button', '', t('runInspect'));
  const stop = node('cu-button', 'danger', t('runStop'));
  stop.hidden = true;
  toolbar.append(picker, inspect, stop);
  const diagnostics = node('div', 'run-note');
  const feedback = node('div', 'library-status');
  const status = node('div', 'run-note', t('runTimelineLoading'));
  const list = node('div', 'run-timeline-list');
  for (const el of [diagnostics, feedback]) el.setAttribute('role', 'status');
  card.append(heading, node('p', 'library-meta', t('runTimelineIntro')), toolbar, diagnostics, feedback, status, list);
  main.append(card);

  const sessions = new Set();
  const date = new Intl.DateTimeFormat(locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'short', timeStyle: 'medium' });
  const join = parts => parts.filter(Boolean).join(' · ');
  const duration = ms => Number.isFinite(ms) && ms >= 0
    ? (ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s') : '';
  const translated = (state, prefix = 'runState_') => {
    if (!state) return t('runTimelineUnknown');
    const key = prefix + state;
    return t(key) === key ? state : t(key);
  };
  const pill = state => node('span', 'pill ' + state, translated(state));
  const note = text => node('div', 'run-note', text);
  const summary = evidence => join([t('runEvidence'), evidence.name,
    evidence.rows != null && t('runRows', { rows: evidence.rows }),
    evidence.complete != null && t(evidence.complete ? 'runComplete' : 'runPartial'),
    evidence.checkpointAvailable && t('runCheckpoint')]);
  const recovery = info => join([t(info.required || info.effectState === 'unknown' ? 'runNeedsCheck' : 'runRecovery'),
    ...[info.status, info.decision, info.strategy, info.action, ...(info.actions || []), info.reason, info.dialog, info.verification]
      .filter(Boolean).map(value => translated(value)),
    info.attempt != null && t('runAttempt', { count: info.attempt }),
    info.readRetries && t('runReadRetries', { count: info.readRetries }),
    info.pageReady != null && t(info.pageReady ? 'runReady' : 'runWaiting'),
    info.reobserved && t('runObserved'), info.fieldMatched && t('runMatched')]);

  function runCard(run, expanded) {
    const item = node('article', 'run-card');
    item.dataset.runId = run.runId;
    const row = node('div', 'run-caption');
    const stale = run.status === 'running' && run.updatedAt != null && Date.now() - run.updatedAt > 300000;
    row.append(pill(stale ? 'stale' : run.status), node('h3', '', run.browserSession || t('runUnscoped')));
    if (run.updatedAt != null && run.updatedAt <= 8640000000000000) row.append(node('time', '', t('runTimelineUpdated', { time: date.format(run.updatedAt) })));
    item.append(row);
    const active = run.steps.filter(step => step.status === 'running');
    const latest = active.at(-1) || run.steps.at(-1);
    const state = node('div', 'run-current');
    if (latest) {
      const target = join([latest.browser, latest.profileKind && translated(latest.profileKind), latest.tabOrigin && translated(latest.tabOrigin), latest.browserTab && t('runTab', { tab: latest.browserTab })]);
      state.append(node('strong', '', translated(latest.tool, 'tool_')), join([target, latest.actionStatus && translated(latest.actionStatus), latest.errorCode]));
      item.append(state);
    }
    const strip = node('div', 'run-strip');
    strip.setAttribute('aria-hidden', 'true');
    for (const step of run.steps) strip.append(node('span', step.status));
    if (latest) item.append(strip);
    const elapsed = run.stats?.elapsedMs ?? (run.startedAt != null && run.updatedAt != null ? run.updatedAt - run.startedAt : null);
    item.append(note(join([t('workflowSteps', { steps: run.stats?.total ?? run.stepCount ?? run.steps.length }),
      active.length > 0 && t('runInFlight', { count: active.length }),
      run.maxSteps && t('runBudget', { count: run.maxSteps }), elapsed > 0 && duration(elapsed), run.reason && translated(run.reason),
      run.checkpointAvailable && !run.evidence?.checkpointAvailable && t('runCheckpoint')])));
    if (run.recovery) item.append(node('div', run.recovery.required ? 'run-warning' : 'run-info', recovery(run.recovery)));
    if (run.evidence) {
      const info = node('div', 'run-info', summary(run.evidence));
      item.append(info);
      if (run.evidence.name && !run.evidence.checkpointAvailable && run.browserSession) {
        const open = node('cu-button', 'link', t('runPreview'));
        const preview = node('div', 'run-preview');
        info.append(open, preview);
        open.onclick = async () => {
          if (preview.childElementCount) { preview.replaceChildren(); open.textContent = t('runPreview'); return; }
          open.disabled = true;
          try {
            const { data, status } = await api('/api/runs/evidence', { method: 'POST', body: JSON.stringify({
              runId: run.runId, browserSession: run.browserSession, name: run.evidence.name }) });
            if (status !== 200 || !data.ok) throw Error();
            const table = node('table');
            for (const [index, cells] of [data.columns, ...data.rows].entries()) {
              const row = node('tr');
              for (const cell of cells) row.append(node(index ? 'td' : 'th', '', cell));
              table.append(row);
            }
            preview.replaceChildren(note(t('runPreviewLimit')), table, node('div', 'run-meta', 'CSV SHA-256 · ' + data.sha256));
            open.textContent = t('runHidePreview');
          } catch { preview.textContent = t('runPreviewError'); }
          finally { open.disabled = false; }
        };
      }
    }
    const trace = node('cu-details', 'run-trace');
    const toggle = node('cu-button', '', t('runDetails'));
    trace.append(toggle, node('div', 'run-meta', run.runId));
    const ol = node('ol');
    for (const step of run.steps) {
      const li = node('li');
      const elapsedMs = step.elapsedMs ?? (step.finishedAt != null && step.startedAt != null ? step.finishedAt - step.startedAt : null);
      li.append(pill(step.status), node('strong', '', translated(step.tool, 'tool_')),
        note(join([step.tool, duration(elapsedMs), step.browser, step.profileKind && translated(step.profileKind), step.tabOrigin && translated(step.tabOrigin), step.browserTab && t('runTab', { tab: step.browserTab }),
          step.actionStatus && translated(step.actionStatus), step.effectState && t('runTimelineEffect') + ' · ' + translated(step.effectState), step.errorCode])));
      if (step.recovery) li.append(note(recovery(step.recovery)));
      if (step.evidence) li.append(note(summary(step.evidence)));
      ol.append(li);
    }
    trace.append(ol);
    trace.open = expanded;
    item.append(trace);
    return item;
  }

  function draw(data) {
    const { runs } = data;
    const previous = new Set([...list.querySelectorAll('cu-details[open]')].map(el => el.parentElement.dataset.runId));
    const focused = document.activeElement?.closest('.run-card')?.dataset.runId;
    const stats = node('div', 'stat-bar');
    const steps = runs.flatMap(run => run.steps);
    for (const [key, value] of [['runRecent', runs.length], ['runFinished', steps.filter(step => step.status === 'done').length],
      ['runFailed', steps.filter(step => step.status === 'failed').length]]) {
      const cell = node('div');
      cell.append(t(key), node('strong', '', String(value)));
      stats.append(cell);
    }
    list.replaceChildren();
    if (data.truncated || data.skipped) list.append(node('div', 'run-warning', t('runLimited')));
    if (!runs.length) {
      list.append(node('div', 'run-empty', t(data.missing ? 'runMissing' : data.source === 'none' ? 'runNoSource' : 'runTimelineEmpty')));
      return;
    }
    list.append(stats);
    for (const run of runs) {
      const item = runCard(run, previous.has(run.runId));
      list.append(item);
      if (run.runId === focused) item.querySelector('.run-trace cu-button').focus({ preventScroll: true });
    }
  }

  let timer, request, signature, modal;
  async function load() {
    clearTimeout(timer);
    request?.abort();
    const current = request = new AbortController();
    const session = picker.value;
    refresh.disabled = true;
    card.setAttribute('aria-busy', 'true');
    try {
      const result = await api('/api/runs/timeline' + (session ? '?browserSession=' + encodeURIComponent(session) : ''), { signal: current.signal });
      if (current.signal.aborted || !card.isConnected) return;
      const data = result.data;
      if (result.status !== 200 || !data.ok) throw Error();
      for (const run of data.runs) {
        if (!run.browserSession || sessions.has(run.browserSession)) continue;
        sessions.add(run.browserSession);
        picker.add(run.browserSession, run.browserSession);
      }
      const next = JSON.stringify([data.runs, data.truncated, data.skipped, data.missing, data.source, Math.floor(Date.now() / 60000)]);
      if (signature !== next) draw(data);
      signature = next;
      stop.hidden = !session || !data.runs.some(run => run.browserSession === session && run.status === 'running');
      status.className = 'run-note';
      status.textContent = join([t('runTimelineSource', { source: t('runSource_' + data.source) }), t('runSynced', { time: date.format(Date.now()) })]);
    } catch {
      if (current.signal.aborted) return;
      status.className = 'library-status err';
      status.textContent = t('runTimelineReadError');
      stop.hidden = true;
    } finally {
      if (current === request && card.isConnected) {
        refresh.disabled = false;
        card.setAttribute('aria-busy', 'false');
        if (auto.checked && !document.hidden) timer = setTimeout(load, 3000);
      }
    }
  }
  const schedule = () => {
    clearTimeout(timer);
    if (auto.checked && !document.hidden) void load();
  };
  auto.onchange = schedule;
  document.addEventListener('visibilitychange', schedule);
  refresh.onclick = load;
  picker.onchange = () => {
    feedback.textContent = '';
    stop.hidden = true;
    signature = undefined;
    list.replaceChildren();
    void load();
  };
  inspect.onclick = async () => {
    inspect.disabled = true;
    diagnostics.textContent = t('runInspecting');
    const check = async url => {
      try { const { status, data } = await api(url); return status === 200 && data.ok ? data : null; }
      catch { return null; }
    };
    const [runtime, extension] = await Promise.all([check('/api/session'), check('/api/browser/extension')]);
    const capability = value => typeof value === 'boolean' ? t(value ? 'optionOn' : 'optionOff') : t('runTimelineUnknown');
    diagnostics.textContent = join([runtime ? t('runCapabilities', { browser: capability(runtime.browser), desktop: capability(runtime.computerUse) }) : t('runNoRuntime'),
      extension?.connectionLabel, extension?.guidance || (!extension && t('runNoExtension'))]);
    inspect.disabled = false;
  };

  // The control channel cancels a whole browser workspace, never a single run.
  // Resolve and pin the instance before confirmation. Never fall back to global Stop.
  const closeModal = () => { modal?.close(); modal?.remove(); modal = undefined; };
  stop.onclick = async () => {
    const browserSession = picker.value;
    if (!browserSession || stop.hidden) return;
    stop.disabled = true;
    feedback.textContent = '';
    try {
      const { status, data } = await api('/api/session?browserSession=' + encodeURIComponent(browserSession));
      if (!card.isConnected || picker.value !== browserSession || stop.hidden) return;
      const instanceId = data.instanceId;
      if (status !== 200 || !data.ok || !instanceId || !data.active) throw Error();
      const accepted = await new Promise(resolve => {
        modal = node('cu-dialog');
        modal.setAttribute('aria-labelledby', 'run-confirm-title');
        const question = node('h3', '', t('runConfirm', { session: browserSession, instance: instanceId }));
        question.id = 'run-confirm-title';
        const buttons = node('div', 'row-actions');
        const cancel = node('cu-button', '', t('cancelRecord'));
        const confirm = node('cu-button', 'danger', t('runStop'));
        cancel.onclick = modal.oncancel = () => resolve(false);
        confirm.onclick = () => resolve(true);
        buttons.append(cancel, confirm);
        modal.append(question, buttons);
        modal.showModal();
      });
      closeModal();
      if (!accepted || !card.isConnected || picker.value !== browserSession || stop.hidden) return;
      const response = await api('/api/session', { method: 'POST', body: JSON.stringify({ op: 'stop', instanceId, browserSession }) });
      if (response.status !== 200 || !response.data.ok || response.data.stopped !== true || response.data.browserSession !== browserSession) throw Error();
      feedback.className = 'library-status ok';
      feedback.textContent = t('runStopSent', { session: browserSession });
      if (card.isConnected) void load();
    } catch {
      feedback.className = 'library-status err';
      feedback.textContent = t('runStopFailed');
    } finally { stop.disabled = false; }
  };
  void load();
  return () => {
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', schedule);
    request?.abort();
    modal?.oncancel?.();
    closeModal();
  };
}
