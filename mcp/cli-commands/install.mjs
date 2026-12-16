import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stderr } from 'node:process';

const labels = { opencode: 'OpenCode', codex: 'Codex', cursor: 'Cursor',
  'claude-desktop': 'Claude Desktop', gemini: 'Gemini CLI', antigravity: 'Antigravity',
  chrome: 'Chrome · 个人浏览器扩展 / Personal browser extension', edge: 'Edge · 个人浏览器扩展 / Personal browser extension' };
const invalid = message => Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' });
const conflict = file => Object.assign(new Error('未更改现有配置，请检查 computer-use 条目或文件格式 / Check existing configuration: ' + file), { code: 'CONFIG_CONFLICT' });

export function clientConfig(client, root) {
  const command = process.execPath;
  // npx caches are disposable. A client added via npx should run the pinned
  // package again instead of pointing into a temporary cache directory.
  const npm = process.env.npm_execpath;
  const fromNpx = root.split(path.sep).includes('_npx') && npm && path.isAbsolute(npm);
  const args = fromNpx
    ? [path.join(path.dirname(npm), 'npm-cli.js'), 'exec', '--yes',
        '--package=@xshu/computer-use-mcp@' + JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version,
        '--', 'computer-use-mcp']
    : [path.join(root, 'mcp', 'server.mjs')];
  if (client === 'codex') return `[mcp_servers.computer-use]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}`;
  if (client === 'opencode') return { mcp: { servers: { 'computer-use': { type: 'local', command: [command, ...args] } } } };
  return { mcpServers: { 'computer-use': { command, args } } };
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
    antigravity: path.join(home, '.gemini', 'antigravity', 'mcp_config.json'),
  };
  if (client === 'opencode') {
    const jsonc = files.opencode + 'c';
    if (existsSync(jsonc) && existsSync(files.opencode)) throw conflict(open);
    if (existsSync(jsonc)) return jsonc;
  }
  return files[client];
}

// Keep existing comments, formatting and client-specific settings. Only insert
// a new property at the opening brace of the root or its server map.
function mergeJson(source, config, file) {
  const blank = token => ' '.repeat(token.length);
  const clean = source.replace(/^\uFEFF/, ' ').replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
    token => token.startsWith('"') ? token : blank(token))
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g, token => token === ',' ? ' ' : token);
  let target;
  try { target = JSON.parse(clean); } catch { throw conflict(file); }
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
  while (key !== 'computer-use' && Object.hasOwn(target, key)) {
    target = target[key];
    if (!object(target)) throw conflict(file);
    let depth = 0;
    const positions = [];
    const section = clean.slice(start);
    for (const match of section.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
      const token = match[0];
      if (token === '{' || token === '[') depth++;
      else if (token === '}' || token === ']') depth--;
      else if (depth === 1 && JSON.parse(token) === key) {
        const open = /^\s*:\s*/.exec(section.slice(match.index + token.length));
        if (open) positions.push(start + match.index + token.length + open[0].length);
      }
      if (!depth) break;
    }
    if (positions.length !== 1 || clean[positions[0]] !== '{') throw conflict(file);
    start = positions[0];
    indent += '  ';
    config = config[key];
    [key] = Object.keys(config);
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
  if (/^\s*(?:\[\s*)?["']?mcp_servers["']?\s*(?:=|\.\s*["']?computer-use["']?\s*[.\]=])/m.test(source)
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

async function choose() {
  const choices = Object.keys(labels);
  const menu = choices.map((name, i) => `  ${i + 1}. ${labels[name]}`).join('\n');
  if (!stdin.isTTY) throw invalid('Choose a client with install <name>: ' + choices.join(', '));
  const prompt = createInterface({ input: stdin, output: stderr });
  try {
    const answer = await prompt.question('选择客户端或浏览器 / Select a client or browser\n' + menu + '\n> ');
    return choices[Number(answer.trim()) - 1] ?? answer.trim().toLowerCase();
  } finally { prompt.close(); }
}

async function connector(browser, root, env, dry, extension) {
  const ext = extension ?? await import('../browser-extension-install.mjs');
  if (!ext.installedBrowsers(env).includes(browser)) throw invalid('未找到浏览器 / Browser not found: ' + browser);
  const page = ext.EXTENSION_PAGES[browser];
  if (dry) return '预览 / Preview: ' + labels[browser] + ' · ' + page;
  const result = await ext.installExtensionHost({ pluginRoot: root, browsers: [browser] });
  if (result.nativeHostIssue || !['added', 'kept'].includes(result.registrations?.[browser])) {
    throw new Error('浏览器通信组件安装失败 / Native host installation failed: ' + (result.nativeHostIssue || browser));
  }
  const state = await ext.extensionInProfiles(browser);
  const ready = '本地连接服务已就绪 / Local connection service ready · ' + labels[browser];
  if (state.installed) {
    const next = !state.enabled
      ? '请启用已有扩展 / Enable the installed extension'
      : result.extensionUpdated
        ? '请重新加载扩展 / Reload the updated extension'
        : '已检测到启用的扩展 / Enabled extension detected';
    return [ready, next, page, '在工具栏打开 Computer Use MCP，选择“已有标签页授权范围”。 / Open Computer Use MCP in the toolbar and choose “Access to existing tabs”.'].join('\n');
  }
  if (!extension && process.platform === 'win32') {
    const explorer = spawn(path.join(env.SystemRoot, 'explorer.exe'), [result.extension], { detached: true, stdio: 'ignore' });
    explorer.on('error', () => {}); // The path below works even without Explorer.
    explorer.unref();
  }
  return [
    ready,
    '扩展目录 / Extension folder: ' + result.extension,
    '在地址栏打开 / Open in address bar: ' + page,
    '开启' + (browser === 'chrome' ? '开发者模式 → 加载未打包的扩展程序' : '开发人员模式 → 加载解压缩的扩展') + ' → 选择上面的目录。已加载时点击重新加载。',
    'Enable Developer mode → Load unpacked → select the folder above. If already loaded, select Reload.',
    '在工具栏打开 Computer Use MCP，确认已开启“允许 AI 操作此浏览器”，再选择授权范围。 / Open Computer Use MCP in the toolbar, check “Allow AI to control this browser” and choose access to existing tabs.',
  ].join('\n');
}

export async function install({ positionals, flags, env, root, extension }) {
  if (positionals.length > 2 || Object.keys(flags).some(key => key !== 'dry-run')
      || (flags['dry-run'] !== undefined && flags['dry-run'] !== true)) throw invalid('Usage: install [client] [--dry-run]');
  const client = positionals[1]?.toLowerCase() ?? await choose();
  if (!Object.hasOwn(labels, client)) throw invalid('可选目标 / Choose: ' + Object.keys(labels).join(', '));
  const dry = flags['dry-run'];
  if (client === 'chrome' || client === 'edge') {
    return { action: 'install', ok: true, text: await connector(client, root, env, dry, extension) };
  }
  const file = configPath(client, env);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw conflict(file);
  const original = stat ? readFileSync(file, 'utf8') : undefined;
  const next = mergeConfig(original ?? '', clientConfig(client, root), file);
  const changed = next !== original;
  const backup = !dry && changed ? save(file, original, next) : null;
  const status = dry ? '预览 / Preview' : changed ? '已配置，请重启客户端 / Configured, restart client' : '已配置 / Already configured';
  return { ok: true, action: 'install', text: [status + ' · ' + labels[client], file,
    ...(backup ? ['备份 / Backup: ' + backup] : [])].join('\n') };
}
