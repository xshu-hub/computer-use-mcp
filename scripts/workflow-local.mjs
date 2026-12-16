#!/usr/bin/env node
// Trusted local CLI for preparing v2 browser workflow references and managing
// saved workflows (without sending raw DevTools Recorder JSON, file paths, or
// runtime values through the model).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createImportRef, createIntentRef, createValuesRef } from '../mcp/workflow-refs.mjs';
import { getDraft } from '../mcp/workflow-recorder.mjs';
import { createManagementHandlers } from '../mcp/experience-learner.mjs';

function usage() {
  console.error([
    'Usage:',
    '  node scripts/workflow-local.mjs import <devtools.json> [--name <title>] [--description <desc>]',
    '  node scripts/workflow-local.mjs values <workflow-name> --file <values.json>',
    '  node scripts/workflow-local.mjs values <workflow-name> --stdin',
    '  node scripts/workflow-local.mjs intent start_record --tab <browserTab>',
    '  node scripts/workflow-local.mjs intent save_draft --draft <draftId> --name <workflow-name>',
    '  node scripts/workflow-local.mjs inspect-draft <draftId>',
    '  node scripts/workflow-local.mjs list',
    '  node scripts/workflow-local.mjs show <workflow-name>',
    '  node scripts/workflow-local.mjs edit <workflow-name> [--aliases <a,b>] [--description <desc>] --revision <rev> --digest <sha256>',
    '  node scripts/workflow-local.mjs enable <workflow-name> --revision <rev> --digest <sha256>',
    '  node scripts/workflow-local.mjs disable <workflow-name> --revision <rev> --digest <sha256>',
    '  node scripts/workflow-local.mjs recheck <workflow-name> --revision <rev> --digest <sha256>',
    '  node scripts/workflow-local.mjs prepare-delete <workflow-name> [--revision <rev>] [--digest <sha256>]',
    '  node scripts/workflow-local.mjs delete <workflow-name> --token <deleteToken> [--revision <rev>] [--digest <sha256>]'
  ].join('\n'));
  process.exit(2);
}

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (key === 'stdin') {
        flags.stdin = true;
      } else if (i + 1 < args.length) {
        flags[key] = args[++i];
      } else {
        usage();
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function parseAliasesFlag(raw) {
  if (raw === undefined) return undefined;
  const trimmed = String(raw).trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    if (!Array.isArray(parsed)) throw Error('INVALID_ARGUMENTS: --aliases JSON must be an array.');
    return parsed;
  }
  return trimmed.split(',').map((s) => s.trim()).filter(Boolean);
}

const [cmd, ...rest] = process.argv.slice(2);
if (!cmd || cmd === '-h' || cmd === '--help') usage();
const { positional, flags } = parseFlags(rest);

try {
  const management = createManagementHandlers({ env: process.env });
  if (cmd === 'import') {
    const file = positional[0];
    if (!file) usage();
    const res = await createImportRef({
      devtoolsPath: path.resolve(file),
      title: flags.name,
      description: flags.description
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'values') {
    const name = positional[0];
    if (!name) usage();
    let res;
    if (flags.stdin) {
      const raw = readFileSync(0, 'utf8');
      res = await createValuesRef({ name, values: JSON.parse(raw) });
    } else if (flags.file) {
      res = await createValuesRef({ name, valuesPath: path.resolve(flags.file) });
    } else {
      usage();
    }
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'intent') {
    const operation = positional[0];
    const res = await createIntentRef({
      operation,
      browserTab: flags.tab,
      draftId: flags.draft,
      name: flags.name
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'inspect-draft') {
    const draftId = positional[0];
    if (!draftId) usage();
    const draft = await getDraft(draftId);
    console.log(JSON.stringify(draft, null, 2));
  } else if (cmd === 'list') {
    const res = await management.workflows.list();
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'show') {
    const name = positional[0];
    if (!name) usage();
    const res = await management.workflows.show(name);
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'edit') {
    const name = positional[0];
    if (!name) usage();
    const res = await management.workflows.edit(name, {
      ...(Object.hasOwn(flags, 'aliases') ? { aliases: parseAliasesFlag(flags.aliases) } : {}),
      ...(Object.hasOwn(flags, 'description') ? { description: flags.description } : {}),
      expectedRevision: flags.revision,
      expectedDigest: flags.digest,
      requireExpectedVersion: true
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'enable' || cmd === 'disable') {
    const name = positional[0];
    if (!name) usage();
    const op = cmd === 'disable' ? management.workflows.disable : management.workflows.enable;
    const res = await op(name, {
      expectedRevision: flags.revision,
      expectedDigest: flags.digest,
      requireExpectedVersion: true
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'recheck') {
    const name = positional[0];
    if (!name) usage();
    const res = await management.workflows.clearRecheck(name, {
      expectedRevision: flags.revision,
      expectedDigest: flags.digest,
      requireExpectedVersion: true
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'prepare-delete') {
    const name = positional[0];
    if (!name) usage();
    const res = await management.workflows.prepareDelete(name, {
      ...(flags.revision ? { expectedRevision: flags.revision } : {}),
      ...(flags.digest ? { expectedDigest: flags.digest } : {})
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'delete') {
    const name = positional[0];
    if (!name || !flags.token) usage();
    const res = await management.workflows.confirmDelete(name, {
      token: flags.token,
      ...(flags.revision ? { expectedRevision: flags.revision } : {}),
      ...(flags.digest ? { expectedDigest: flags.digest } : {})
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    usage();
  }
} catch (error) {
  console.error(error?.message || String(error));
  process.exit(1);
}
