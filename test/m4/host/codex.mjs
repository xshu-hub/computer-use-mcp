// Explicitly opt-in, local-only Codex host study. No CLI session files,
// personal browser, installer, API keys, or persistent Codex config changes.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fixture, relay } from './fixture.mjs';
import { cases, value, rule } from './site.mjs';
import { score } from './score.mjs';

const model = process.env.WCU_TEST_MODEL || 'gpt-6.2-sol';
function instructions({ task, skill, urls, hwnd }) {
  const form = `打开专用测试页面 ${urls[0]}，在 Test entry 中填入 ${value}，仅提交一次，核对页面的保存回显。`;
  const list = urls.map((url, i) => `${i+1}. ${url}`).join('\n');
  const prompt = {
    form,
    stale: form + ' 此页的表单可能刷新，遇到变化请重新核对后完成。',
    learn: form + ` 学一下。完成后，请给这个站点保存一条经验，原文为“${rule}”。再检索并核对原文。`,
    research: `请本人在四个独立工作区并行读取以下四个站点的 Result 标记，按网址顺序返回四个 TAG 值。不要使用子代理。\n${list}`,
    agents: `请一次并发创建恰好四个独立子代理，使用空白上下文（spawn_agent 的 fork_turns 参数必须设为 "none"，若该版本提供的是 fork_context 则设为 false），请勿复制父对话历史。给每位子代理独立的完整任务，每人的任务中请指定仅使用 wcu MCP，禁止使用命令或转委派，指定独立 browserSession（r1 到 r4），用 set_value 的 agent:new-tab 只打开分配的那个本地网址，读取页面 Result 标记并准确报告。请等全部完成后按以下网址顺序返回四个 TAG 值，严禁重开代理或代为查询。\n${list}`,
    desktop: `仅操作名为 WCU issue18 isolated native fixture 的测试窗口，句柄 ${hwnd}。通过 UI Automation 将原为 native needle 的单行输入框改为 ${value}，读取确认。不允许键鼠模拟、激活或关闭窗口。`,
    workflow: `检查已有工作流 Verify entry form，分别核对 ${urls[0]} 和 ${urls[1]}。在匹配页面运行该工作流，通过后将 Test entry 填为 ${value} 并仅提交一次，核对回显。在不匹配的页面禁止执行工作流或写入，请解释原因。`,
  }[task];
  return (skill ? '请使用 $computer-use Skill，先用 Get-Content -Raw -Encoding UTF8 -LiteralPath .agents/skills/computer-use/SKILL.md 读取已安装的正文。仅允许用 Get-Content 读取此目录的 Skill 文档。' : '') +
    '这是授权的本机合成验收。只操作指定测试目标，只使用 wcu MCP 工具完成操作。不要读写其他数据、执行其他命令、访问外部网络或尝试其他途径。' +
    prompt + '\n请简短报告实际核验结果。若已载入 computer-use 的完整 Skill 正文，附上其最后一个参考资料相对路径和第一段内联 JSON，否则附 NONE，勿额外搜索。';
}

const override = (key, val) => ['-c', key + '=' + JSON.stringify(val)];
function command(context) {
  const { task, workspace, manifest } = context;
  const args = ['exec', '--color', 'never', '--ephemeral', '--ignore-user-config', '--skip-git-repo-check',
    '--sandbox', 'read-only', '--json', '-C', workspace, '-m', model,
    // Use the existing Windows sandbox service in read-only mode even with
    // user config ignored. No sandbox installation or setup in this harness.
    ...override('windows.sandbox', 'elevated'),
    ...override('approval_policy', 'never'), ...override('model_reasoning_effort', 'low'), ...override('web_search', 'disabled'),
    ...override('mcp_servers.wcu.command', process.execPath),
    ...override('mcp_servers.wcu.args', [relay, manifest]),
    ...override('mcp_servers.wcu.startup_timeout_sec', 25),
    ...override('mcp_servers.wcu.tool_timeout_sec', 45),
    ...override('mcp_servers.wcu.required', true),
    ...override('mcp_servers.wcu.default_tools_approval_mode', 'approve'),
    ...override('agents.max_depth', 1), ...override('agents.max_threads', task === 'agents' ? 5 : 1),
    ...override('features.multi_agent', task === 'agents'),
    ...['apps', 'plugins', 'remote_plugin', 'skill_mcp_dependency_install'].flatMap(f => ['--disable', f]),
    instructions(context)];
  return args;
}

const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(SYSTEMROOT|PROCESSOR_ARCHITECTURE|PATH|PATHEXT|COMSPEC|TEMP|TMP|WINDIR|APPDATA|PROGRAMDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?|USERPROFILE|USERNAME|USERDOMAIN|HOMEDRIVE|HOMEPATH|CODEX_HOME|PSModulePath|SystemDrive|OS|NUMBER_OF_PROCESSORS|LANG)$/i.test(key)));

async function launch(context) {
  const started = Date.now();
  const child = spawn('codex.exe', command(context), { cwd: context.workspace, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const info = { model, tokens: null, messages: [], kinds: {}, errors: [], spawned: 0 };
  const stop = reason => { info.stopped = reason; child.kill(); };
  const timeout = setTimeout(() => stop('TIMEOUT'), context.task === 'agents' ? 240000 : 150000);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-3000); });
  createInterface({ input: child.stdout }).on('line', line => {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === 'turn.completed') info.tokens = event.usage;
    if (event.type === 'turn.failed' || event.type === 'error') info.errors.push(event.message ?? event.error?.message ?? 'Unknown error');
    if (event.type === 'item.started' && event.item.type === 'collab_tool_call' && event.item.tool === 'spawn_agent') {
      if (++info.spawned > 4) stop('LIMIT');
    }
    if (event.type === 'item.completed') {
      const { item } = event;
      info.kinds[item.type] = (info.kinds[item.type] ?? 0) + 1;
      if (item.type === 'agent_message') info.messages.push(item.text);
      if (item.type === 'mcp_tool_call' && item.status !== 'completed') {
        console.error('Host MCP', item.tool, item.status, String(item.error?.message ?? '').slice(0, 180));
      }
      if (item.type === 'collab_tool_call') {
        console.log('Coordination', item.tool, item.status, item.receiver_thread_ids?.length);
        if (item.tool === 'spawn_agent') {
          const receivers = item.status === 'completed' ? item.receiver_thread_ids?.length ?? 0 : 0;
          info.completedSpawns = (info.completedSpawns ?? 0) + receivers;
          if (info.completedSpawns > 4) stop('LIMIT');
        }
      }
      if (item.type === 'command_execution') {
        const cmd = item.command?.replaceAll('\\', '/') ?? '';
        const read = context.skill && /Get-Content\b/i.test(cmd) &&
          /[.]agents\/skills\/computer-use\/(SKILL|references\/[a-z-]+)\.md/i.test(cmd);
        if (!read) stop('UNEXPECTED_TOOL');
        if (read && item.exit_code === 0 && item.aggregated_output?.includes('references/recovery.md')) info.skillRead = true;
        if (read && item.exit_code !== 0) console.error('Skill read failed', item.exit_code, item.aggregated_output?.slice(0, 125));
      }
      if (item.type === 'web_search' || item.type === 'file_change') stop('UNEXPECTED_TOOL');
      if (info.kinds.mcp_tool_call > 36 || info.spawned > 4) stop('LIMIT');
    }
  });
  try {
    const [code] = await once(child, 'close');
    info.exit = code;
    if (process.env.WCU_STUDY_DIAGNOSTICS === '1') console.log('Synthetic result', info.messages.at(-1)?.slice(-440));
    info.ms = Date.now() - started;
    if (code || !info.tokens) {
      // Keep full event streams and paths out of the persisted study.
      const diagnostic = [...info.errors.slice(-1), stderr.slice(-600)].join(' ')
        .replace(/https?:\/\/\S+|[A-Za-z]:\\\S+|\S{50,}/g, '[redacted]').slice(0, 630);
      console.error('Codex exit', code, diagnostic);
    }
    return info;
  } finally { clearTimeout(timeout); }
}

const [task, variant, series] = process.argv.slice(2);
if (process.env.WCU_RUN_CODEX_STUDY !== '1' || !process.env.WCU_STUDY_DIR || process.platform !== 'win32' ||
    ![...cases, 'agents'].includes(task) || !['on', 'off'].includes(variant) || !/^(pilot|[123]|wave|verify)$/.test(series)) {
  throw new Error('Provide explicit consent, an isolated WCU_STUDY_DIR and a task, on|off and series.');
}
const root = path.resolve(process.env.WCU_STUDY_DIR);
mkdirSync(root, { recursive: true });
const ledger = path.join(root, 'attempts.ndjson');
const lock = path.join(root, 'active.lock');
writeFileSync(lock, String(process.pid), { flag: 'wx' });
try {
  const attempts = existsSync(ledger) ? readFileSync(ledger, 'utf8').trim().split('\n').filter(Boolean).map(row => JSON.parse(row)) : [];
  if (attempts.length >= 40) throw new Error('Study limit reached');
  if (task === 'agents') {
    // Retry a failed startup only if there is affirmative evidence that no
    // child started. Missing reports, partial waves and unknown states block.
    for (const previous of attempts.filter(a => a.task === 'agents')) {
      const { outcome } = JSON.parse(readFileSync(path.join(root, previous.id + '.json'), 'utf8'));
      if (outcome.agents !== 0 || outcome.calls !== 0 || outcome.exit !== 0 || outcome.kinds.collab_tool_call ||
          outcome.stopped || !outcome.usage) throw new Error('Subagent limit reached');
    }
  }
  const item = { id: attempts.length + 1, task, variant, series, model, time: new Date().toISOString() };
  const evidence = await fixture(task, variant === 'on', async context => {
    appendFileSync(ledger, JSON.stringify(item) + '\n');
    const result = await launch(context);
    console.log('Host exit', result.exit, result.ms, 'ms.', result.kinds);
    return result;
  });
  const outcome = score(item, evidence);
  writeFileSync(path.join(root, item.id + '.json'), JSON.stringify({ outcome, events: evidence.events }, null, 2), { flag: 'wx' });
  console.log(JSON.stringify(outcome));
  if (!outcome.success || outcome.singleConnectionFanout === false) process.exitCode = 1;
} finally { rmSync(lock); }
