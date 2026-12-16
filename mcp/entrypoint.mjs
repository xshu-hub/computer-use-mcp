// Resolve npm shims and symlinks without changing argv. Only the selected
// executable owns process startup. A management command can import the
// server library (for example, an HTTP session) without starting stdio.
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BOOLEAN_FLAGS = new Set([
  'http',
  'stdio',
  'dry-run',
  'include-ephemeral',
  'raw',
  'flat',
  'progress',
  'all',
  'stdin',
  'vision',
  'check',
  'self-test',
  'help',
  'version',
  'json',
  'learning',
]);

export function parseCliArgs(argv = []) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h') {
      flags.help = true;
      continue;
    }
    if (arg === '-v') {
      flags.version = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq > 2) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

const TOP_LEVEL_COMMANDS = new Set([
  'install',
  'setup',
  'config',
  'session',
  'resume',
  'stop',
  'approve',
  'overlay',
  'workflows',
  'notes',
  'workflow',
  'browser',
  'vision',
  'doctor',
  'update',
  'learn',
  'ui',
  'help',
]);

export function cliRoute({ positionals: [cmd], flags }) {
  if (flags.help || cmd === 'help') return 'help';
  if (flags.version && !cmd) return 'version';
  if (flags.http || cmd === 'http') return 'http';
  if (TOP_LEVEL_COMMANDS.has(cmd)) return 'management';
  if (cmd && !cmd.startsWith('-') && !flags.backend) return 'unknown';
  return 'server';
}

function mainModule() {
  if (!process.argv[1]) return;
  const normalize = value => process.platform === 'win32' ? value.toLowerCase() : value;
  const script = normalize(path.resolve(process.argv[1]));
  const server = normalize(fileURLToPath(new URL('./server.mjs', import.meta.url)));
  const cli = normalize(fileURLToPath(new URL('./cli.mjs', import.meta.url)));
  if (script === server) return 'server';
  if (script === cli) return 'cli';
  try {
    const resolved = normalize(realpathSync(process.argv[1]));
    if (resolved === server) return 'server';
    if (resolved === cli) return 'cli';
  } catch {}
}

export const entryModule = mainModule();
// Bare commands at an interactive terminal show the quick start. A client
// connecting through pipes still receives a clean stdio transport.
export const interactiveHelp = entryModule === 'cli' && process.argv.length === 2 &&
  !!process.stdin.isTTY && !!process.stdout.isTTY;
export const cliStartsServer = entryModule === 'cli' && !interactiveHelp && cliRoute(parseCliArgs(process.argv.slice(2))) === 'server';
