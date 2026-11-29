import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildEntryHandler } from '../src/entry.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vibemission-entry-'));
  const path = join(dir, 'test.sqlite');
  let now = 10_000;
  let store = openStore(path);
  const clock = () => now;
  const extraStores = [];
  let handler = buildEntryHandler(store, clock);
  t.after(() => {
    for (const connection of extraStores) connection.close();
    store.close();
    rmSync(dir, { recursive: true });
  });
  const a = store.insertTask({ title: '分享页', session_id: 'session-a', status: 'running' }, now);
  const b = store.insertTask({ title: '支付页', session_id: 'session-b', status: 'running' }, now);
  return {
    a, b,
    parallel: () => {
      const connection = openStore(path);
      extraStores.push(connection);
      return buildEntryHandler(connection, clock);
    },
    call: (operation, args = {}) => handler({ operation, scope: 'feishu:chat-a:sender-a', ...args }),
    advance: (ms) => { now += ms; },
    restart: () => {
      store.close();
      store = openStore(path);
      handler = buildEntryHandler(store, () => now);
    },
    update: (task, fields) => store.updateTask(task.id, fields, now),
  };
}

test('follow-ups keep the task and session after restart; scope and ambiguity isolated', (t) => {
  const { call, a, b, restart, advance } = fixture(t);
  call('bind', { task_id: a.id });
  restart();
  assert.equal(call('preview', { text: '只改手机端' }).taskId, a.id);
  assert.equal(call('preview', { text: '只改手机端', scope: 'feishu:chat-b:sender-a' }).status, 'clarify');
  assert.equal(call('preview', { text: '只改手机端', scope: 'feishu:chat-a:sender-b' }).status, 'clarify');
  assert.equal(call('preview', { text: '刚才横屏那条先取消' }).taskId, a.id);
  assert.equal(call('preview', { text: `取消 #${a.id}` }).status, 'pass');
  assert.equal(call('preview', { text: `我同意 #${a.id}` }).status, 'pass');
  assert.equal(call('preview', { text: `#${a.id} 可以合入了` }).status, 'pass');
  assert.equal(call('preview', { text: `#${a.id} 这个批准了` }).status, 'pass');
  assert.equal(call('preview', { text: '另外做支付' }).status, 'pass');
  call('bind', { task_id: b.id });
  assert.equal(call('preview', { text: '再改一版' }).status, 'clarify');
  assert.equal(call('preview', { text: '改成方案 B', quoted_task_id: a.id }).taskId, a.id);
  assert.equal(call('preview', { text: `改 #${a.id}`, quoted_task_id: b.id }).status, 'clarify');
  assert.equal(call('preview', { text: `#${a.id} 对比 #${b.id}` }).status, 'clarify');
  advance(16 * 60_000);
  assert.equal(call('preview', { text: '再改一版' }).status, 'clarify');
  assert.equal(call('preview', { text: `TP- ${a.id} 改手机端` }).taskId, a.id);
});

test('a scope can resolve an ambiguous original without creating another message', (t) => {
  const { call, a, b } = fixture(t);
  call('bind', { task_id: a.id });
  call('bind', { task_id: b.id });
  const message = call('receive', { message_id: 'clarify', text: '只改手机端' }).message;
  assert.equal(message.status, 'clarify');
  assert.throws(() => call('resolve', { message_id: 'clarify', task_id: 999 }), /confirmed active task/);
  const resolved = call('resolve', { message_id: 'clarify', task_id: a.id });
  assert.equal(resolved.id, message.id);
  assert.equal(call('claim', { message_id: 'clarify' }).message.target_session_id, 'session-a');
  assert.equal(call('report').received, 1);
});

test('duplicate and competing claims cannot send twice; unresolved earlier messages retain order', (t) => {
  const { call, parallel: connect, a, restart } = fixture(t);
  const first = { message_id: 'm1', text: `#${a.id} 改成方案 B` };
  call('receive', first);
  call('receive', { message_id: 'm2', text: '再补一张图' });
  restart();
  const parallel = connect();
  assert.equal(call('receive', first).duplicate, true);
  assert.equal(call('claim', { message_id: 'm2' }).reason, 'earlier_message_pending');
  const claim = call('claim', { message_id: 'm1' });
  assert.equal(claim.claimed, true);
  assert.equal(parallel({ operation: 'claim', scope: 'feishu:chat-a:sender-a', message_id: 'm1' }).claimed, false);
  assert.throws(() => call('finish', { message_id: 'm1', claim_token: 'wrong', outcome: 'sent' }), /claim/);
  call('finish', { message_id: 'm1', claim_token: claim.claim_token, outcome: 'sent' });
  assert.equal(call('claim', { message_id: 'm1' }).claimed, false);
  assert.equal(call('claim', { message_id: 'm2' }).message.target_session_id, 'session-a');
  assert.equal(call('report').duplicate_events, 1);
});

test('explicit rejection can be retried, expired claims are held until verified', (t) => {
  const { call, a, advance, restart } = fixture(t);
  const message_id = 'retry';
  call('receive', { message_id, text: `#${a.id} 改成方案 B` });
  const original = call('claim', { message_id });
  call('finish', { message_id, claim_token: original.claim_token, outcome: 'retry' });
  const retry = call('claim', { message_id });
  assert.notEqual(retry.claim_token, original.claim_token);
  restart();
  advance(60_000);
  assert.equal(call('pending').messages[0].status, 'uncertain');
  assert.equal(call('claim', { message_id }).claimed, false);
  assert.throws(() => call('reconcile', { message_id, outcome: 'sent' }), /evidence/);
  call('reconcile', { message_id, outcome: 'sent', evidence: 'verified host receipt' });
  assert.equal(call('claim', { message_id }).message.status, 'sent');
  assert.equal(call('report').delivery_time_measured, 0);
});

test('queued follow-ups wait for the first session and cannot silently move to a replacement', (t) => {
  const { call, a, update } = fixture(t);
  update(a, { session_id: null });
  const message_id = 'queued';
  call('receive', { message_id, text: `#${a.id} 再改一版` });
  assert.equal(call('claim', { message_id }).reason, 'awaiting_session');
  update(a, { session_id: 'first' });
  const first = call('claim', { message_id });
  call('finish', { message_id, claim_token: first.claim_token, outcome: 'retry' });
  update(a, { session_id: 'replacement' });
  assert.equal(call('claim', { message_id }).reason, 'session_changed');
  call('rebind', { message_id, evidence: 'owner approved replacement session' });
  assert.equal(call('claim', { message_id }).message.target_session_id, 'replacement');
});

test('report counts missing acknowledgements and delivery, while recent open timers are censored', (t) => {
  const { call, a, advance } = fixture(t);
  assert.equal(call('report').ack_p95_ms, null);
  const text = `#${a.id} 改一下`;
  call('receive', { message_id: 'on-time', text });
  advance(500);
  call('ack', { message_id: 'on-time' });
  const claim = call('claim', { message_id: 'on-time' });
  call('finish', { message_id: 'on-time', claim_token: claim.claim_token, outcome: 'sent' });
  call('receive', { message_id: 'absent', text });
  advance(61_000);
  call('receive', { message_id: 'recent', text });
  const report = call('report');
  assert.equal(report.ack_p95_ms, 500);
  assert.equal(report.ack_late_rate, 0.5);
  assert.equal(report.delivery_within_60s_rate, 0.5);
  assert.equal(report.received, 3);
  assert.equal(report.acknowledged, 1);
  assert.equal(report.sent, 1);
  assert.equal(call('report', { scope: 'feishu:other:sender' }).received, 0);
});
