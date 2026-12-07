import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { resolveLedgerTarget } from '../install.mjs';

test('D23: WorkBuddy installer defaults to shared ledger from ~/.agents/mcp.json when present', () => {
  const shared = '/tmp/vibemission/shared/ledger/tasks.sqlite';
  const res = resolveLedgerTarget({
    argv: [],
    env: {},
    home: '/tmp/home',
    adapterRoot: '/tmp/repo/adapters/workbuddy/taskpier',
    repoRoot: '/tmp/repo',
    exists: (p) => p === join('/tmp/home', '.agents', 'mcp.json'),
    readFile: () => JSON.stringify({ mcpServers: { taskpier: { env: { TASKPIER_DB_PATH: shared } } } }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'shared');
  assert.equal(res.dbPath, shared);
  assert.equal(res.source, 'agents:mcp.json');
  assert.equal(res.warnings.length, 0);
});

test('D23: defaults to <repo>/shared/ledger/tasks.sqlite and warns if legacy local isolated db exists', () => {
  const legacyLocal = join('/tmp/repo/adapters/workbuddy/taskpier', '.taskpier', 'tasks.sqlite');
  const res = resolveLedgerTarget({
    argv: [],
    env: {},
    home: '/tmp/home',
    adapterRoot: '/tmp/repo/adapters/workbuddy/taskpier',
    repoRoot: '/tmp/repo',
    exists: (p) => p === legacyLocal,
    readFile: () => '{}',
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'shared');
  assert.equal(res.dbPath, join('/tmp/repo', 'shared', 'ledger', 'tasks.sqlite'));
  assert.equal(res.warnings.length, 1);
  assert.ok(res.warnings[0].includes('遗留本地独立库'));
});

test('D23: --isolated opts into local db and warns when shared ledger already exists', () => {
  const shared = join('/tmp/repo', 'shared', 'ledger', 'tasks.sqlite');
  const res = resolveLedgerTarget({
    argv: ['--isolated'],
    env: {},
    home: '/tmp/home',
    adapterRoot: '/tmp/repo/adapters/workbuddy/taskpier',
    repoRoot: '/tmp/repo',
    exists: (p) => p === shared,
    readFile: () => '{}',
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'isolated');
  assert.equal(res.dbPath, join('/tmp/repo/adapters/workbuddy/taskpier', '.taskpier', 'tasks.sqlite'));
  assert.equal(res.warnings.length, 1);
  assert.ok(res.warnings[0].includes('分叉'));
});

test('D23: --require-shared refuses --isolated mode', () => {
  const res = resolveLedgerTarget({
    argv: ['--isolated', '--require-shared'],
    env: {},
    home: '/tmp/home',
    adapterRoot: '/tmp/repo/adapters/workbuddy/taskpier',
    repoRoot: '/tmp/repo',
    exists: () => false,
    readFile: () => '{}',
  });

  assert.equal(res.ok, false);
  assert.ok(res.error.includes('拒绝使用 --isolated'));
});
