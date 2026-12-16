// Standalone CLI command module for dual-era loopback Streamable HTTP (M2 D2, contracts-m2 §1/§5).
// Supports:
//   computer-use-mcp serve --http [--host 127.0.0.1|::1] [--port 0..65535] [--protocol=legacy|modern]
//   computer-use-mcp http serve [--host 127.0.0.1|::1] [--port 0..65535] [--protocol=legacy|modern]
//   computer-use-mcp http pair --name <label> [--out <private-file>]
//   computer-use-mcp http list
//   computer-use-mcp http revoke <clientId>
//   computer-use-mcp http stop [--instance <id>]
import { serveHttp } from '../mcp-http.mjs';
import { invokeManagement } from '../management-ui.mjs';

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

function parseHost(raw) {
  if (raw === undefined) return '127.0.0.1';
  if (typeof raw !== 'string') {
    throw cliError('INVALID_ARGUMENTS', '--host must be 127.0.0.1 or ::1.');
  }
  const value = raw.trim();
  if (value !== '127.0.0.1' && value !== '::1') {
    throw cliError('WCU_NON_LOOPBACK_FORBIDDEN', `--host must be 127.0.0.1 or ::1, got: ${raw}`, 403);
  }
  return value;
}

function parseProtocol(raw) {
  if (raw === undefined) return 'legacy';
  if (typeof raw !== 'string') {
    throw cliError('INVALID_ARGUMENTS', '--protocol must be legacy or modern.');
  }
  const value = raw.trim().toLowerCase();
  if (value !== 'legacy' && value !== 'modern') {
    throw cliError('INVALID_ARGUMENTS', '--protocol must be legacy or modern.');
  }
  return value;
}

export async function run({
  managementService,
  startup,
  appFactory,
  hostPorts,
  flags = {},
  positionals = [],
  env = process.env,
  signal,
  getConfigNotices,
  controlTransport,
} = {}) {
  const first = positionals[0];
  const sub = first === 'http' ? positionals[1] : first;

  if (flags.http === true || sub === 'serve') {
    if (flags.stdio) {
      throw cliError('INVALID_ARGUMENTS', 'Cannot combine --http with --stdio.');
    }
    if (first === 'http' && sub !== 'serve') {
      throw cliError('INVALID_ARGUMENTS', 'Use --http with serve, without --stdio.');
    }
    const host = parseHost(flags.host);
    const port = parsePort(flags.port);
    const protocol = parseProtocol(flags.protocol);
    const listener = await serveHttp({
      startup,
      host,
      port,
      protocol,
      appFactory,
      managementService,
      hostPorts,
      signal,
      env,
      getConfigNotices,
      controlTransport,
    });
    return {
      result: {
        ok: true,
        action: 'http-serve',
        url: listener.url,
        host: listener.host,
        port: listener.port,
        protocol: listener.protocol,
        instanceId: listener.instanceId,
      },
      close: listener.close,
    };
  }

  if (sub === 'pair') {
    const label = typeof flags.name === 'string'
      ? flags.name
      : (typeof positionals[2] === 'string' ? positionals[2] : '');
    if (!label.trim()) {
      throw cliError('INVALID_ARGUMENTS', 'http pair requires --name <label>.');
    }
    if (flags.out === true) {
      throw cliError('INVALID_ARGUMENTS', '--out requires a target file path.');
    }
    const out = typeof flags.out === 'string' ? flags.out : undefined;
    const paired = await invokeManagement(managementService, {
      command: 'http.pair',
      payload: { label, ...(out !== undefined ? { out } : {}) },
      source: 'cli',
      signal,
      startup,
      env,
    });
    return { ok: true, ...paired };
  }

  if (sub === 'list') {
    const listed = await invokeManagement(managementService, {
      command: 'http.list',
      payload: {},
      source: 'cli',
      signal,
      startup,
      env,
    });
    if (Array.isArray(listed)) return { ok: true, pairings: listed };
    return { ok: true, ...listed };
  }

  if (sub === 'revoke') {
    const clientId = typeof positionals[2] === 'string'
      ? positionals[2]
      : (typeof flags.client === 'string' ? flags.client : (typeof flags.id === 'string' ? flags.id : ''));
    if (!clientId.trim()) {
      throw cliError('INVALID_ARGUMENTS', 'http revoke requires <clientId>.');
    }
    const revoked = await invokeManagement(managementService, {
      command: 'http.revoke',
      payload: { clientId: clientId.trim() },
      source: 'cli',
      signal,
      startup,
      env,
    });
    return { ok: true, ...revoked };
  }

  if (sub === 'stop') {
    if (flags.instance === true) {
      throw cliError('INVALID_ARGUMENTS', '--instance requires an instance ID.');
    }
    const instanceId = typeof flags.instance === 'string'
      ? flags.instance
      : (typeof positionals[2] === 'string' ? positionals[2] : null);
    const stopped = await invokeManagement(managementService, {
      command: 'http.stop',
      payload: { instanceId },
      source: 'cli',
      signal,
      startup,
      env,
    });
    return { ok: true, ...stopped };
  }

  throw cliError('UNKNOWN_COMMAND', `Unknown http subcommand: ${sub ?? '(none)'}. Expected serve, pair, list, revoke, or stop.`);
}
