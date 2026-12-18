import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scopeFor } from './ci-scope.mjs';

const branch = { event: 'push', ref: 'refs/heads/feature/master' };
const master = { event: 'push', ref: 'refs/heads/master' };
const pr = { event: 'pull_request', ref: 'refs/pull/42/merge' };
const docs = ['README.md', 'README.en.md', 'docs/impl/verification.md', 'assets/logo.png',
  'assets/manifest.json', 'assets/icon.svg', 'screenshots.json'];

test('manual runs, reusable full verification and tags always use the full matrix', () => {
  assert.equal(scopeFor({ ...branch, event: 'workflow_dispatch' }, docs), 'full');
  assert.equal(scopeFor({ ...master, full: true }, docs), 'full');
  assert.equal(scopeFor({ ...branch, ref: 'refs/tags/v1.2.3' }, docs), 'full');
});

test('npm release PRs verify the full matrix before tagging without duplicating branch push jobs', () => {
  const headRef = 'release/npm-0.4.1';
  const files = ['package.json', 'package-lock.json'];
  assert.equal(scopeFor({ ...pr, headRef }, files), 'full');
  assert.equal(scopeFor({ ...branch, headRef }, files), 'quick');
  assert.equal(scopeFor({ ...pr, headRef: headRef + '-experiment' }, files), 'core');
});

test('documentation and gallery changes do not need Windows', () => {
  for (const request of [branch, master, pr]) assert.equal(scopeFor(request, docs), 'docs');
});

test('mixed changes, executable fixtures, package resources and CI follow code policy', () => {
  for (const file of ['mcp/server.mjs', 'docs/design/tools/check_parity_coverage.py',
    'docs/design/parity-matrix.md', 'docs/wiki/clients/README.md', 'skills/example/SKILL.md',
    'assets/render.mjs', '.github/workflows/ci.yml', 'package-lock.json', 'extension/icons/icon-16.png']) {
    const files = [...docs, file];
    assert.equal(scopeFor(branch, files), 'quick', file);
    assert.equal(scopeFor(master, files), 'core', file);
    assert.equal(scopeFor(pr, files), 'core', file);
  }
});

test('empty diffs and new branches never qualify for documentation-only checks', () => {
  assert.equal(scopeFor(branch, []), 'quick');
  assert.equal(scopeFor(pr, []), 'core');
  assert.equal(scopeFor({ ...master, before: '0'.repeat(40) }), 'core');
  assert.equal(scopeFor({ ...branch, before: '--invalid' }), 'quick');
});
