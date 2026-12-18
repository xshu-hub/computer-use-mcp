import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';

function documentation(file) {
  // The Wiki ships in the package and the parity matrix is a test input.
  if (file.startsWith('docs/wiki/') || file === 'docs/design/parity-matrix.md') return false;
  return /^(README(\.en)?\.md|CHANGELOG\.md|screenshots\.json|assets\/manifest\.json)$/.test(file)
    || /^docs\/.+\.md$/.test(file)
    || /^assets\/.+\.(md|png|svg)$/.test(file);
}

export function scopeFor({ event, ref, full, before, headRef }, files) {
  if (full || event === 'workflow_dispatch' || ref.startsWith('refs/tags/')) return 'full';
  // Exercise the release matrix before publishing an immutable version tag.
  if (event === 'pull_request' && /^release\/npm-\d+\.\d+\.\d+$/.test(headRef ?? '')) return 'full';
  files ??= changedFiles(event, before);
  if (files.length && files.every(documentation)) return 'docs';
  return event === 'pull_request' || ref === 'refs/heads/master' ? 'core' : 'quick';
}

function changedFiles(event, before) {
  // The default PR checkout is GitHub's test merge. Its first parent is the base.
  const base = event === 'pull_request' ? 'HEAD^1' : before;
  if (event !== 'pull_request' && (!/^[a-f0-9]{40}$/.test(base) || /^0+$/.test(base))) return [];
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    // A multi-commit push may start outside the two commits checked out by CI.
    if (event === 'push' && git('rev-parse', 'HEAD^1').trim() !== base) {
      git('fetch', '--no-tags', '--depth=1', 'origin', base);
    }
    // Include both paths of a rename, including code moved into docs.
    return git('diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--').split('\0').filter(Boolean);
  } catch {
    console.warn('::warning::Could not compare commits. Running code checks.');
    return [];
  }
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_HEAD_REF: headRef, FULL, BEFORE, GITHUB_OUTPUT, GITHUB_STEP_SUMMARY } = process.env;
  const scope = scopeFor({ event, ref, headRef, full: FULL === 'true', before: BEFORE });
  console.log('CI scope:', scope);
  appendFileSync(GITHUB_OUTPUT, `scope=${scope}\n`);
  appendFileSync(GITHUB_STEP_SUMMARY, `CI scope: **${scope}**\n`);
}
