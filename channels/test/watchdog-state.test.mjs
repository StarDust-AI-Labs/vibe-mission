import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadWatchdogState, saveWatchdogState, claimWatchdogKeys, mutateWatchdogState } from '../feishu/watchdog-state.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_MODULE = pathToFileURL(join(HERE, '..', 'feishu', 'watchdog-state.mjs')).href;

function freshDir() {
  return mkdtempSync(join(tmpdir(), 'wd-state-'));
}

test('load/save：缺失 → 空状态；roundtrip 保留 active/resolved', () => {
  const dir = freshDir();
  const p = join(dir, 'state.json');
  const missing = loadWatchdogState(p);
  assert.equal(missing.corrupted, false);
  assert.deepEqual(missing.state, { active: {}, resolved: {} });

  saveWatchdogState(p, { active: { 'a:b@fp': { base: 'a:b', firstSeen: 't1', lastSentAt: 't1' } }, resolved: { 'c:d': { base: 'c:d', resolvedAt: 't2' } } });
  const loaded = loadWatchdogState(p);
  assert.equal(loaded.corrupted, false);
  assert.ok(loaded.state.active['a:b@fp']);
  assert.ok(loaded.state.resolved['c:d']);
});

test('原子写：落盘后无 .tmp 残留；损坏/非法结构 → 重置空状态并标记 corrupted', () => {
  const dir = freshDir();
  const p = join(dir, 'state.json');
  saveWatchdogState(p, { active: {}, resolved: {} });
  assert.deepEqual(readdirSync(dir).filter((f) => f.includes('.tmp-')), [], '原子写不留临时文件');

  writeFileSync(p, '{ not-json !!!');
  const bad = loadWatchdogState(p);
  assert.equal(bad.corrupted, true);
  assert.deepEqual(bad.state.active, {});

  writeFileSync(p, JSON.stringify({ active: 'not-an-object' }));
  assert.equal(loadWatchdogState(p).corrupted, true);
});

test('claim：首次 claim 成功；重复 claim → alreadyClaimed；时间戳入状态', () => {
  const dir = freshDir();
  const p = join(dir, 'state.json');
  const now = new Date('2026-11-29T03:00:00Z');
  const r1 = claimWatchdogKeys(p, ['type:obj@fp1', 'type:obj2'], { now });
  assert.deepEqual(r1.claimed, ['type:obj@fp1', 'type:obj2']);
  assert.deepEqual(r1.alreadyClaimed, []);

  const r2 = claimWatchdogKeys(p, ['type:obj@fp1', 'type:obj3'], { now });
  assert.deepEqual(r2.claimed, ['type:obj3']);
  assert.deepEqual(r2.alreadyClaimed, ['type:obj@fp1']);

  const state = JSON.parse(readFileSync(p, 'utf8'));
  assert.equal(state.active['type:obj@fp1'].base, 'type:obj');
  assert.equal(state.active['type:obj@fp1'].lastSentAt, '2026-11-29T03:00:00.000Z');
});

test('mutate：锁内读-改-写，返回 mutator 结果', () => {
  const dir = freshDir();
  const p = join(dir, 'state.json');
  const r = mutateWatchdogState(p, (state) => {
    state.active['k'] = { base: 'k', firstSeen: 't', lastSentAt: 't' };
    return { touched: Object.keys(state.active).length };
  });
  assert.deepEqual(r, { touched: 1 });
  assert.ok(loadWatchdogState(p).state.active['k']);
});

test('并发 claim：多个进程同时抢同一 key → 恰好一个 claimed（原子 claim）', async () => {
  const dir = freshDir();
  const statePath = join(dir, 'state.json');
  // 独立进程 helper：claim 同一个 key，输出 JSON 结果
  const helper = join(dir, 'claim-helper.mjs');
  writeFileSync(helper, `
import { claimWatchdogKeys } from ${JSON.stringify(STATE_MODULE)};
const [statePath, key] = process.argv.slice(2);
process.stdout.write(JSON.stringify(claimWatchdogKeys(statePath, [key])));
`);
  const N = 4;
  const results = await Promise.all(Array.from({ length: N }, () => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [helper, statePath, 'type:obj@race-fp']);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.on('error', reject);
  })));
  const parsed = results.map((r) => JSON.parse(r.out));
  const winners = parsed.filter((r) => r.claimed.length === 1);
  assert.equal(winners.length, 1, `恰好一个进程 claim 成功（实际 ${winners.length}）`);
  const losers = parsed.filter((r) => r.alreadyClaimed.length === 1);
  assert.equal(losers.length, N - 1, '其余进程看到 alreadyClaimed');

  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(Object.keys(state.active).length, 1);
});

test('并发不同 key：各进程 claim 各自的 key → 全部成功', async () => {
  const dir = freshDir();
  const statePath = join(dir, 'state.json');
  const helper = join(dir, 'claim-helper.mjs');
  writeFileSync(helper, `
import { claimWatchdogKeys } from ${JSON.stringify(STATE_MODULE)};
const [statePath, key] = process.argv.slice(2);
process.stdout.write(JSON.stringify(claimWatchdogKeys(statePath, [key])));
`);
  const keys = ['t:o1@fp', 't:o2@fp', 't:o3@fp'];
  const results = await Promise.all(keys.map((key) => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [helper, statePath, key]);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ out }));
    p.on('error', reject);
  })));
  const parsed = results.map((r) => JSON.parse(r.out));
  assert.equal(parsed.filter((r) => r.claimed.length === 1).length, keys.length, '不同 key 互不冲突');
  assert.ok(existsSync(statePath));
});
