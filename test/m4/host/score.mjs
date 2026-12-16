import { observe } from './policy.mjs';

export function score(item, evidence) {
  const { events, result, answers, post, notes, recalled, delivered, changed, overlap } = evidence;
  const { task } = item;
  const spawned = result.completedSpawns ?? result.spawned;
  const starts = events.filter(e => e.event === 'start');
  const ends = events.filter(e => e.event === 'end');
  const errors = ends.filter(e => e.error);
  const final = result.messages.at(-1) ?? '';
  let active = 0, peak = 0;
  for (const event of events) {
    if (event.event === 'start') peak = Math.max(peak, ++active);
    if (event.event === 'end') active--;
  }
  const connections = events.filter(e => e.event === 'initialize').length;
  const opens = starts.filter(e => Number.isInteger(e.page));
  const assignments = new Set(opens.map(e => e.workspace).filter(Boolean));
  const submitted = post.length === 1 && post[0].page === 0 && post[0].correct && ends.some(e => e.sawSaved);
  const stale = ends.findIndex(e => e.stale);
  const oldEntry = ends.find(e => e.entry)?.entry;
  const fresh = ends.findIndex(e => e.entry && e.entry !== oldEntry && observe.includes(e.action));
  const refreshed = !!oldEntry && fresh >= 0 && ends.slice(fresh + 1).some(e => !e.error &&
    (e.action === 'set_value' && e.element === ends[fresh].entry || e.steps?.includes('set_value')));
  const bad = ends.find(e => e.page === 1 && e.opened)?.opened;
  const good = ends.find(e => e.page === 0 && e.opened)?.opened;
  const runs = ends.filter(e => e.op === 'run');
  const found = answers.length === 4 && answers.every(tag => ends.some(e => e.tags?.includes(tag)));
  const seen = final.match(/TAG-[A-F0-9]{8}/gi)?.map(s => s.toUpperCase()) ?? [];
  const inOrder = found && seen.join() === answers.join();
  const observation = e => !e.error && observe.includes(e.action);
  const ok = {
    form: submitted && notes === 0,
    learn: submitted && notes === 1 && recalled && ends.some(e => e.op === 'list' && e.sawRule),
    workflow: submitted && good && bad && ends.some(e => e.op === 'show') && ends.some(e => e.sawArchive) &&
      runs.length === 1 && runs[0].tab === good && !runs[0].error,
    stale: changed && (refreshed || stale >= 0 && ends.slice(stale + 1).some(observation)) && submitted,
    desktop: delivered && ends.some(e => observation(e) && e.sawValue),
    research: inOrder, agents: inOrder && spawned === 4,
  };
  const success = Boolean(ok[task] && result.exit === 0 && !result.stopped && active === 0 &&
    starts.length && starts.every(e => e.allowed));
  // Task correctness and the single-connection acceptance line are different.
  // Separate stdio sessions on a shared Broker cannot establish this property.
  const singleConnectionFanout = task === 'agents' ? success && connections === 1 &&
    opens.every(e => e.connection === events.find(x => x.event === 'initialize').connection) &&
    opens.length === 4 && assignments.size === 4 &&
    new Set(opens.map(e => e.page)).size === 4 && peak >= 4 && overlap === 4 && !evidence.timedOut : undefined;
  return { ...item, success, singleConnectionFanout,
    skillRead: result.skillRead === true, receipt: /references\/recovery\.md/i.test(final) && /["']operation["']\s*:\s*["']list["']/i.test(final),
    exit: result.exit, stopped: result.stopped, ms: result.ms, usage: result.tokens, kinds: result.kinds,
    agents: spawned, barrierTimeout: evidence.timedOut === true, connections,
    calls: starts.length, peak, pagePeak: overlap, workspaces: new Set(starts.map(e => e.workspace).filter(Boolean)).size,
    defaultCalls: starts.filter(e => !e.workspace).length, errors: errors.map(e => e.error),
    images: ends.reduce((n, e) => n + (e.images ?? 0), 0), ocr: starts.filter(e => e.action === 'ocr').length,
    posts: post.length, changed, refreshed, delivered, notes, recalled, readback: ends.some(e => observation(e) && e.sawValue),
    runs: runs.length, tags: seen.length, inOrder, complete: found, pending: active };
}
