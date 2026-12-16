// Offline validation of records supplied by an authorized human operator.
// File hashes protect against mix-ups. They cannot attest a human observation.
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { manualRequirements } from './requirements.mjs';
import { getCandidateGitSha } from '../m2/integration/gate-lib.mjs';

const check = (ok, message) => { if (!ok) throw new Error('LIVE_EVIDENCE_INVALID: ' + message); };
const label = value => typeof value === 'string' && value.trim().length >= 3 && value.length <= 300 &&
  !/^(?:pending|unknown|n\/a|skip|todo|placeholder|none|tbd|未测试|待补|未执行)$/i.test(value.trim());
const isoTime = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT.*Z$/.test(value) &&
  Number.isFinite(Date.parse(value)) && Date.parse(value) <= Date.now() + 60000;

export function evidenceTemplate(gateId, candidateGitSha = getCandidateGitSha()) {
  const requirements = manualRequirements[gateId];
  check(requirements, 'choose a manual gate from ' + Object.keys(manualRequirements).join(', '));
  return {
    schemaVersion: 1, gateId, candidateGitSha, recordedAt: null, operator: '', environment: '',
    exclusiveSession: false, cleanupVerified: false, artifacts: { 'run.log': '' },
    checks: Object.fromEntries(Object.entries(requirements).map(([key, expected]) =>
      [key, { expected, observed: null, artifact: '' }])),
  };
}

function validateReading(value, expected) {
  if (Object.hasOwn(expected, 'equals')) return value === expected.equals;
  if (expected.description) return label(value);
  return Number.isFinite(value) && value >= (expected.min ?? 0) && value <= (expected.max ?? Infinity) &&
    (!expected.integer || Number.isSafeInteger(value));
}

export async function verifyEvidence(gateId, { evidence, candidateGitSha }) {
  check(evidence, 'missing --evidence=<manifest.json> for ' + gateId);
  const file = path.resolve(evidence);
  // NTFS file identifiers can exceed Number.MAX_SAFE_INTEGER.
  const stat = await lstat(file, { bigint: true });
  check(stat.isFile() && stat.size <= 1024n * 1024n, 'expected a regular manifest smaller than 1 MiB');
  const bytes = await readFile(file);
  let report;
  try { report = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw Error('LIVE_EVIDENCE_INVALID: invalid manifest JSON'); }
  check(report?.schemaVersion === 1 && report.gateId === gateId, 'wrong schema or gate');
  check(/^[a-f0-9]{40,64}$/.test(candidateGitSha) && report.candidateGitSha === candidateGitSha, 'candidate mismatch');
  check(isoTime(report.recordedAt) && label(report.operator) && label(report.environment), 'missing time, operator or environment');
  check(report.exclusiveSession === true && report.cleanupVerified === true, 'exclusive session and cleanup confirmation required');
  const requirements = manualRequirements[gateId];
  const artifacts = report.artifacts;
  check(artifacts && !Array.isArray(artifacts) && typeof artifacts === 'object', 'artifact hashes required');
  const files = new Set();
  check(report.checks && typeof report.checks === 'object' && !Array.isArray(report.checks), 'check records required');
  for (const [key, expected] of Object.entries(requirements)) {
    const record = report.checks[key];
    check(record && validateReading(record.observed, expected), key + ' requires ' + JSON.stringify(expected));
    check(typeof record.artifact === 'string' && /^[\w-][\w.-]{0,119}$/.test(record.artifact) &&
      Object.hasOwn(artifacts, record.artifact) && /^[a-f0-9]{64}$/i.test(artifacts[record.artifact]), key + ' needs a hashed attachment');
    files.add(record.artifact);
  }
  check(Object.keys(report.checks).length === Object.keys(requirements).length, 'unexpected checks');
  check(files.size === Object.keys(artifacts).length, 'unreferenced attachment');
  const folder = await realpath(path.dirname(file));
  const sources = [file];
  for (const name of files) {
    const src = path.join(folder, name);
    const s = await lstat(src, { bigint: true });
    check(s.isFile(), 'attachment must be a regular file');
    check(s.size > 0n && s.size <= 64n * 1024n * 1024n, 'attachment size must be between 1 byte and 64 MiB');
    check(path.dirname(await realpath(src)) === folder, 'attachment outside the manifest directory');
    check(s.dev !== stat.dev || s.ino !== stat.ino, 'attachment is the manifest itself');
    const digest = createHash('sha256').update(await readFile(src)).digest('hex');
    check(digest === artifacts[name].toLowerCase(), 'attachment digest mismatch');
    sources.push(src);
  }
  // Avoid echoing operator names, raw device details or provider configuration.
  return { status: 'PASS', evidencePaths: sources, metrics: { mode: 'manual-review', recordedAt: report.recordedAt,
    observations: Object.keys(requirements).length, artifacts: files.size,
    manifestSha256: createHash('sha256').update(bytes).digest('hex') } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , gateId, output] = process.argv;
  const json = JSON.stringify(evidenceTemplate(gateId), null, 2) + '\n';
  if (output) {
    const { writeFile } = await import('node:fs/promises');
    await writeFile(output, json, { flag: 'wx' });
  } else process.stdout.write(json);
}
