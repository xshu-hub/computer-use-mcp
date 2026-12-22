import { spawn } from 'node:child_process';
import { resolveDataPaths } from '../data-paths.mjs';
import { removeRetiredSettings } from '../settings.mjs';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';

const labels = { opencode: 'OpenCode', codex: 'Codex', cursor: 'Cursor',
  'claude-desktop': 'Claude Desktop', gemini: 'Gemini CLI', antigravity: 'Antigravity',
  chrome: 'Chrome', edge: 'Edge' };
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' });
const conflict = file => Object.assign(new Error('未更改现有配置，请检查 cu-mcp 条目或文件格式 / Check existing configuration: ' + file), { code: 'CONFIG_CONFLICT' });

const packageName = '@xshu/computer-use-mcp';
const packageVersion = root => JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const isFile = file => statSync(file, { throwIfNoEntry: false })?.isFile();

// Use the invoking npm or a standard location relative to this Node. Never
// discover an npm installation by searching the client's command or PATH.
function localNpmPaths() {
  const bin = path.dirname(process.execPath);
  const npm = process.env.npm_execpath;
  const paths = [path.join(bin, 'node_modules/npm/bin/npm-cli.js')];
  if (process.platform !== 'win32') paths.push(path.resolve(bin, '../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(bin, '../share/nodejs/npm/bin/npm-cli.js'));
  if (npm && path.isAbsolute(npm) && /^(?:npm|npx)-cli\.js$/.test(path.basename(npm))) {
    paths.unshift(path.join(path.dirname(npm), 'npm-cli.js'));
  }
  return paths;
}

function npxCommand(npm, version) {
  return [process.execPath, npm, 'exec', '--yes', `--package=${packageName}@${version}`, '--', 'cu-mcp'];
}

function pinnedNpxVersion(entry) {
  const cmd = entry?.command;
  if (entry?.type !== 'local' || !Array.isArray(cmd) || cmd.length !== 7 || typeof cmd[4] !== 'string') return null;
  const version = cmd[4].slice(`--package=${packageName}@`.length);
  if (!/^\d+\.\d+\.\d+(?:-[a-z\d-]+(?:\.[a-z\d-]+)*)?(?:\+[a-z\d-]+(?:\.[a-z\d-]+)*)?$/i.test(version)) return null;
  return localNpmPaths().some(npm => isDeepStrictEqual(cmd, npxCommand(npm, version)) && isFile(npm)) ? version : null;
}

// Registration migration only. A different package's entry point is never
// launched by doctor, even if its directory happens to look like ours.
function installedPackage(entry) {
  const cmd = entry?.command;
  if (entry?.type !== 'local' || !Array.isArray(cmd) || cmd.length !== 2 || cmd[0] !== process.execPath) return false;
  const server = cmd[1];
  if (typeof server !== 'string' || !path.isAbsolute(server) || /^[\\/]{2}/.test(server)) return false;
  const root = path.dirname(path.dirname(server));
  if (!root.endsWith(path.join(path.sep, 'node_modules', packageName)) || server !== path.join(root, 'mcp/server.mjs')) return false;
  try {
    const manifest = path.join(root, 'package.json');
    if (!isFile(manifest) || !isFile(server)) return false;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    return pkg.name === packageName && pkg.bin?.['cu-mcp'] === 'mcp/cli.mjs';
  } catch { return false; }
}

export function clientConfig(client, root) {
  // npx caches are disposable. A client added via npx should run the pinned
  // package again instead of pointing into a temporary cache directory.
  const npm = root.split(path.sep).includes('_npx') && localNpmPaths().find(isFile);
  const [command, ...args] = npm ? npxCommand(npm, packageVersion(root)) : [process.execPath, path.join(root, 'mcp', 'server.mjs')];
  if (client === 'codex') return `[mcp_servers.cu-mcp]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}`;
  if (client === 'opencode') return { mcp: { servers: { 'cu-mcp': { type: 'local', command: [command, ...args] } } } };
  return { mcpServers: { 'cu-mcp': { command, args } } };
}

function configPath(client, env) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const open = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const files = {
    opencode: path.join(open, 'opencode.json'),
    codex: path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml'),
    cursor: path.join(home, '.cursor', 'mcp.json'),
    'claude-desktop': path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'),
    gemini: path.join(home, '.gemini', 'settings.json'),
    antigravity: path.join(home, '.gemini', 'config', 'mcp_config.json'),
  };
  if (client === 'opencode') {
    const jsonc = files.opencode + 'c';
    if (existsSync(jsonc) && existsSync(files.opencode)) throw conflict(open);
    if (existsSync(jsonc)) return jsonc;
  }
  return files[client];
}

function parseJsonc(source, file) {
  const blank = token => ' '.repeat(token.length);
  const clean = source.replace(/^\uFEFF/, ' ').replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('"') ? token : blank(token))
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? ' ' : token);
  let target;
  try { target = JSON.parse(clean); } catch { throw conflict(file); }
  return { target, clean };
}

// Match only the server installed from this exact package, never an unrelated
// service named computer-use. Preserve client-specific timeouts and overrides.
function ownServer(entry, expected) {
  return entry?.type === 'local' && Array.isArray(entry.command) &&
    isDeepStrictEqual(entry.command, expected.command);
}

function upgradeOpenCodeName(source, clean, start, target, expected, file) {
  const old = target['computer-use'];
  if (!ownServer(old, expected)) return null;
  const both = Object.hasOwn(target, 'cu-mcp');
  if (both && !isDeepStrictEqual(old, target['cu-mcp'])) throw conflict(file);
  let depth = 0, begin = -1, end = -1;
  for (const match of clean.slice(start).matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const token = match[0], at = start + match.index;
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') {
      depth--;
      if (begin >= 0 && end < 0 && depth === 1) end = at + 1;
    } else if (depth === 1 && JSON.parse(token) === 'computer-use' && /^\s*:/.test(clean.slice(at + token.length))) {
      if (begin >= 0) throw conflict(file);
      begin = at;
    }
    if (!depth) break;
  }
  if (begin < 0 || end < 0) throw conflict(file);
  let next;
  if (!both) next = source.slice(0, begin) + '"cu-mcp"' + source.slice(begin + /^"(?:\\.|[^"\\])*"/.exec(clean.slice(begin))[0].length);
  else {
    const comma = /^\s*,/.exec(clean.slice(end));
    if (comma) end += comma[0].length;
    else {
      const before = clean.slice(0, begin).trimEnd();
      if (!before.endsWith(',')) throw conflict(file);
      begin = before.length - 1;
    }
    next = source.slice(0, begin) + source.slice(end);
  }
  parseJsonc(next, file);
  return next;
}

// clean has exactly the offsets of source, including JSONC comments and BOM.
function memberStart(clean, start, key, file) {
  let depth = 0, position;
  const section = clean.slice(start);
  for (const match of section.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const token = match[0];
    if (token === '{' || token === '[') depth++;
    else if (token === '}' || token === ']') depth--;
    else if (depth === 1 && JSON.parse(token) === key) {
      const open = /^\s*:\s*/.exec(section.slice(match.index + token.length));
      if (open) {
        if (position !== undefined) throw conflict(file);
        position = start + match.index + token.length + open[0].length;
      }
    }
    if (!depth) break;
  }
  if (position === undefined) throw conflict(file);
  return position;
}

function mergeJson(source, config, file) {
  const { target: root, clean } = parseJsonc(source, file);
  let target = root;
  const openCode = Boolean(config.mcp);
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!object(target)) throw conflict(file);
  // OpenCode v1 stored entries under mcp directly. Keep that shape for existing clients.
  if (config.mcp && object(target.mcp) && !Object.hasOwn(target.mcp, 'servers')
      && Object.values(target.mcp).some(item => object(item) && ('type' in item || 'enabled' in item))) {
    config = { mcp: config.mcp.servers };
  }
  let start = clean.indexOf('{');
  let indent = '  ';
  let [key] = Object.keys(config);
  while (key !== 'cu-mcp' && Object.hasOwn(target, key)) {
    target = target[key];
    if (!object(target)) throw conflict(file);
    start = memberStart(clean, start, key, file);
    if (clean[start] !== '{') throw conflict(file);
    indent += '  ';
    config = config[key];
    [key] = Object.keys(config);
  }
  if (openCode && key === 'cu-mcp') {
    const upgraded = upgradeOpenCodeName(source, clean, start, target, config[key], file);
    if (upgraded !== null) return upgraded;
    if (ownServer(target[key], config[key])) return source;
    if (pinnedNpxVersion(target[key]) || (pinnedNpxVersion(config[key]) && installedPackage(target[key]))) {
      const entry = memberStart(clean, start, key, file);
      const at = memberStart(clean, entry, 'command', file);
      // The recognized array contains strings only. Skip quoted brackets in paths.
      for (const token of clean.slice(at).matchAll(/"(?:\\.|[^"\\])*"|\]/g)) {
        if (token[0] === ']') return source.slice(0, at) + JSON.stringify(config[key].command) + source.slice(at + token.index + 1);
      }
      throw conflict(file);
    }
  }
  if (Object.hasOwn(target, key)) {
    if (isDeepStrictEqual(target[key], config[key])) return source;
    throw conflict(file);
  }
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const text = JSON.stringify(config[key], null, 2).replaceAll('\n', newline + indent);
  const insert = newline + indent + JSON.stringify(key) + ': ' + text + (Object.keys(target).length ? ',' : '');
  return source.slice(0, start + 1) + insert + source.slice(start + 1);
}

function mergeConfig(source, config, file) {
  if (typeof config !== 'string') {
    if (!source.trim()) return JSON.stringify(config, null, 2) + '\n';
    return mergeJson(source, config, file);
  }
  if (source.replaceAll('\r\n', '\n').trimEnd().endsWith(config)) return source;
  // Append one TOML table without rewriting another tool's configuration.
  if (/^\s*(?:\[\s*)?["']?mcp_servers["']?\s*(?:=|\.\s*["']?cu-mcp["']?\s*[.\]=])/m.test(source)
      || source.includes('"""') || source.includes("'''")) throw conflict(file);
  return source + (source ? '\n\n' : '') + config + '\n';
}

function save(file, previous, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const options = { flag: 'wx', mode: 0o600 };
  if (previous === undefined) {
    writeFileSync(file, text, options);
    return;
  }
  const temp = file + '.' + randomUUID() + '.tmp';
  const backup = file + '.before-computer-use-' + randomUUID() + '.bak';
  writeFileSync(temp, text, options);
  try {
    if (readFileSync(file, 'utf8') !== previous) throw conflict(file);
    writeFileSync(backup, previous, options);
    renameSync(temp, file);
    return backup;
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

function settingsUpgrade(env) {
  const file = env.WCU_CONFIG_FILE?.trim() ? path.resolve(env.WCU_CONFIG_FILE.trim()) : resolveDataPaths(env).configFile;
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw conflict(file);
  const raw = readFileSync(file, 'utf8');
  let config;
  try { config = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { throw conflict(file); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw conflict(file);
  if (!removeRetiredSettings(config)) return null;
  return { file, raw, next: JSON.stringify(config, null, 2) + '\n' };
}

// Verify discovery without allowing a config file to choose a program to run.
// This checks the global registration and a fresh stdio handshake, not TUI state.
export async function checkOpenCode({ env, root }) {
  const file = configPath('opencode', env);
  const expected = clientConfig('opencode', root).mcp.servers['cu-mcp'];
  const { target } = existsSync(file) ? parseJsonc(readFileSync(file, 'utf8'), file) : { target: {} };
  const entry = (target?.mcp?.servers ?? target?.mcp)?.['cu-mcp'];
  const failure = error => ({ ok: false, error, file, hint: 'cu-mcp install opencode' });
  if (!entry) return failure('OPENCODE_NOT_CONFIGURED');
  if (entry.enabled === false) return failure('OPENCODE_DISABLED');
  const pinned = pinnedNpxVersion(entry);
  if (pinned && pinned !== packageVersion(root)) return failure('OPENCODE_NPX_VERSION_MISMATCH');
  if (!pinned && (expected.command.length !== 2 || !ownServer(entry, expected))) return failure('OPENCODE_COMMAND_MISMATCH');
  // Probe the very package running this doctor. npm exec could download a
  // package or resolve an unrelated project-local binary from the current cwd.
  const child = spawn(process.execPath, [path.join(root, 'mcp', 'server.mjs')], {
    env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout });
  const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n');
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
      resolve(result);
    };
    const fail = () => finish(failure('OPENCODE_STDIO_FAILED'));
    const timer = setTimeout(fail, 15000);
    child.once('error', fail);
    child.stdin.once('error', fail);
    child.once('exit', fail);
    let version;
    lines.on('line', line => {
      let msg;
      try { msg = JSON.parse(line); } catch { return fail(); }
      if (msg.error) return fail();
      if (msg.id === 1) {
        if (msg.result?.serverInfo?.name !== 'cu-mcp') return fail();
        version = msg.result.serverInfo.version;
        send('notifications/initialized', {});
        send('tools/list', {}, 2);
      } else if (msg.id === 2) {
        const tools = msg.result?.tools;
        if (!version || !Array.isArray(tools)) return fail();
        finish({ ok: true, file, configured: true, stdio: 'ok', version, tools: tools.length,
          scope: pinned ? 'pinned npm registration + current package stdio (npm exec not run)' : 'global registration + fresh stdio process',
          customEnvironment: Boolean(entry.environment) });
      }
    });
    send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cu-mcp-doctor', version: '1' } }, 1);
  });
}

async function choose(zh) {
  const choices = Object.keys(labels);
  const menu = [zh ? '选择 AI 客户端' : 'Choose your AI client'];
  for (const [i, name] of choices.entries()) {
    if (name === 'chrome') menu.push('', zh ? '个人浏览器扩展（可选，专用浏览器无需安装）' : 'Optional extension for your personal browser');
    menu.push(`  ${i + 1}. ${labels[name]}`);
  }
  if (!stdin.isTTY) throw invalid('Choose a client with install <name>: ' + choices.join(', '));
  const prompt = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await prompt.question(menu.join('\n') + (zh ? '\n请输入编号 > ' : '\nEnter a number > '));
    return choices[Number(answer.trim()) - 1] ?? answer.trim().toLowerCase();
  } finally { prompt.close(); }
}

async function connector(browser, root, env, dry, extension, zh) {
  const ext = extension ?? await import('../browser-extension-install.mjs');
  if (!ext.installedBrowsers(env).includes(browser)) throw invalid((zh ? '未找到浏览器 ' : 'Browser not found · ') + labels[browser]);
  const page = ext.EXTENSION_PAGES[browser];
  if (dry) return (zh ? '预览 · ' : 'Preview · ') + labels[browser] + ' · ' + page;
  const result = await ext.installExtensionHost({ pluginRoot: root, browsers: [browser] });
  if (result.nativeHostIssue || !['added', 'kept'].includes(result.registrations?.[browser])) {
    throw new Error((zh ? '浏览器通信组件安装失败 · ' : 'Native host installation failed · ') + (result.nativeHostIssue || browser));
  }
  const state = await ext.extensionInProfiles(browser);
  const ready = labels[browser] + (zh ? ' · 本地连接服务已就绪' : ' · Local connection service ready');
  const access = zh ? '在工具栏打开 Computer Use MCP，选择“已有标签页授权范围”。'
    : 'Open Computer Use MCP in the toolbar and choose “Access to existing tabs”.';
  if (state.installed) {
    const next = !state.enabled
      ? (zh ? '请启用已有扩展' : 'Enable the installed extension')
      : result.extensionUpdated
        ? (zh ? '请重新加载扩展' : 'Reload the updated extension')
        : (zh ? '扩展已启用' : 'Enabled extension detected');
    return [ready, state.enabled && !result.extensionUpdated ? next : next + ' · ' + page, access].join('\n');
  }
  if (!extension && process.platform === 'win32') {
    const explorer = spawn(path.join(env.SystemRoot, 'explorer.exe'), [result.extension], { detached: true, stdio: 'ignore' });
    explorer.on('error', () => {}); // The path below works even without Explorer.
    explorer.unref();
  }
  return [
    ready,
    (zh ? '1. 在地址栏打开 ' : '1. Open ') + page,
    zh ? '2. 开启' + (browser === 'chrome' ? '开发者模式 → 加载未打包的扩展程序' : '开发人员模式 → 加载解压缩的扩展') + '，选择以下目录'
      : '2. Enable Developer mode → Load unpacked and choose this folder',
    '   ' + result.extension,
    '3. ' + access,
  ].join('\n');
}

export async function install({ positionals, flags, env, root, extension }) {
  if (positionals.length > 2 || Object.entries(flags).some(([key, value]) => key !== 'dry-run' || value !== true)) {
    throw invalid('Usage: install [client] [--dry-run]');
  }
  const zh = /^zh/i.test(env.WCU_LOCALE || Intl.DateTimeFormat().resolvedOptions().locale);
  const client = positionals[1]?.toLowerCase() ?? await choose(zh);
  if (!Object.hasOwn(labels, client)) throw invalid('可选目标 / Choose: ' + Object.keys(labels).join(', '));
  const dry = flags['dry-run'];
  if (client === 'chrome' || client === 'edge') {
    return { action: 'install', ok: true, text: await connector(client, root, env, dry, extension, zh) };
  }
  const file = configPath(client, env);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw conflict(file);
  const original = stat ? readFileSync(file, 'utf8') : undefined;
  const next = mergeConfig(original ?? '', clientConfig(client, root), file);
  const changed = next !== original;
  const upgrade = settingsUpgrade(env);
  const settingsBackup = !dry && upgrade && save(upgrade.file, upgrade.raw, upgrade.next);
  const backup = !dry && changed ? save(file, original, next) : null;
  const mcpLabel = changed ? (dry ? (zh ? '将配置' : 'Will configure') : (zh ? '已配置' : 'Configured'))
    : (zh ? '已配置，无需修改' : 'Already configured');
  const lines = [(dry ? (zh ? '预览 · ' : 'Preview · ') : '') + labels[client] + ' · MCP ' + mcpLabel];
  if (dry) lines.push('  ' + file);
  if (upgrade) lines.push(dry ? (zh ? '将清理旧设置' : 'Will clean retired settings') :
    (zh ? '旧设置已清理，备份于 ' : 'Retired settings cleaned. Backup at ') + settingsBackup);
  if (client === 'opencode') lines.push(zh ? '连接检查 · cu-mcp doctor --opencode' : 'Check connection · cu-mcp doctor --opencode');
  if (backup) lines.push((zh ? '配置备份 · ' : 'Config backup · ') + backup);
  if (!dry && changed) lines.push(zh ? '重启 ' + labels[client] + ' 后生效。' : 'Restart ' + labels[client] + ' to apply changes.');
  return { ok: true, action: 'install', text: lines.join('\n') };
}
