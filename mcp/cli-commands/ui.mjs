// Standalone CLI command module for the loopback Management UI (M2/M3 D2, contracts-m2 §1/§5, C-188).
// Supports:
//   cu-mcp ui [--host 127.0.0.1|::1|localhost] [--port 0..65535] [--locale en|zh] [--install-dir <dir>] [--offline]
import path from 'node:path';
import { createLocalUiServer, normalizeUiLocale } from '../management-ui.mjs';

function cliError(code, message, status = 400) {
  return Object.assign(new Error(`${code}: ${message}`), { code, status });
}

function parsePort(raw) {
  if (raw === undefined) return 0;
  if (typeof raw === 'number') {
    if (Number.isSafeInteger(raw) && raw >= 0 && raw <= 65535) return raw;
    throw cliError('INVALID_ARGUMENTS', '--port must be an integer in 0..65535.');
  }
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw cliError('INVALID_ARGUMENTS', '--port must be an integer in 0..65535.');
  }
  const value = Number(raw.trim());
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw cliError('INVALID_ARGUMENTS', '--port must be an integer in 0..65535.');
  }
  return value;
}

export async function run({
  managementService,
  startup,
  hostPorts,
  flags = {},
  env = process.env,
  signal,
  identity = null,
} = {}) {
  if (flags.host === true) {
    throw cliError('INVALID_ARGUMENTS', '--host requires a loopback address.');
  }
  if (flags.locale === true) {
    throw cliError('INVALID_ARGUMENTS', '--locale requires a value (en or zh).');
  }
  const host = typeof flags.host === 'string' ? flags.host : '127.0.0.1';
  const port = parsePort(flags.port);
  const locale = typeof flags.locale === 'string'
    ? normalizeUiLocale(flags.locale, { strict: true })
    : normalizeUiLocale(env.WCU_LOCALE || Intl.DateTimeFormat().resolvedOptions().locale);

  const updateOptions = (flags['install-dir'] || flags.offline)
    ? {
      ...(typeof flags['install-dir'] === 'string' && flags['install-dir'].trim()
        ? { installDir: path.resolve(flags['install-dir'].trim()) }
        : {}),
      ...(flags.offline ? { offline: true } : {}),
    }
    : null;

  const ui = await createLocalUiServer({
    managementService,
    startup,
    host,
    port,
    locale,
    hostPorts,
    signal,
    env,
    identity,
    updateOptions,
  });

  return {
    result: {
      ok: true,
      action: 'ui',
      url: ui.launchUrl,
      baseUrl: ui.url,
      host: ui.host,
      port: ui.port,
      locale: ui.locale,
      sessionToken: ui.sessionToken,
    },
    close: ui.close,
  };
}
