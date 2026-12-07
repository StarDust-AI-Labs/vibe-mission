import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createBurstAggregator,
  immediateFlushReason,
  makeBucketKey,
  mergeBurstMessages,
} from '../ingress/burst-aggregator.mjs';

function makeManualClock() {
  let now = 1_700_000_000_000;
  const timers = new Map();
  let nextId = 1;
  return {
    clock: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, due: now + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    advance: async (ms) => {
      now += ms;
      for (const [id, t] of [...timers.entries()]) {
        if (t.due <= now) {
          timers.delete(id);
          await t.fn();
        }
      }
    },
  };
}

test('makeBucketKey isolates by channel, conversationId, and senderId', () => {
  const a = makeBucketKey({ channel: 'wechat', conversationId: 'c1', senderId: 'u1' });
  const b = makeBucketKey({ channel: 'feishu', conversationId: 'c1', senderId: 'u1' });
  assert.notEqual(a, b);
});

test('immediateFlushReason bypasses silence window for anchors, urgent words, and short decisions', () => {
  assert.equal(immediateFlushReason({ text: '#12 改一下按钮' }), 'anchor');
  assert.equal(immediateFlushReason({ text: '暂停一下' }), 'urgent');
  assert.equal(immediateFlushReason({ text: '同意' }), 'decision');
  assert.equal(immediateFlushReason({ text: '帮我加一个导出按钮' }), null);
});

test('mergeBurstMessages applies later-overrides-earlier semantics while preserving audit metadata', () => {
  const res = mergeBurstMessages([
    { messageId: 'm1', text: '帮我做一个导出功能', ts: 100 },
    { messageId: 'm2', text: '导出成 CSV', ts: 200 },
    { messageId: 'm3', text: '不对，改成导出 Markdown', ts: 300 },
  ]);
  assert.equal(res.hasRevision, true);
  assert.equal(res.revisions.length, 1);
  assert.equal(res.revisions[0].superseded, '导出成 CSV');
  assert.ok(!res.mergedText.includes('导出成 CSV'), 'superseded line should be replaced');
  assert.ok(res.mergedText.includes('不对，改成导出 Markdown'));
});

test('createBurstAggregator merges consecutive messages in silence window and isolates channels', async () => {
  const sim = makeManualClock();
  const batches = [];
  const agg = createBurstAggregator({
    silenceMs: 2500,
    maxWindowMs: 10000,
    clock: sim.clock,
    setTimer: sim.setTimer,
    clearTimer: sim.clearTimer,
    onFlush: (b) => batches.push(b),
  });

  agg.push({ channel: 'wechat', conversationId: 'dm1', senderId: 'u1', messageId: 'w1', text: '帮我建个接口', ts: sim.clock() });
  await sim.advance(1000);
  agg.push({ channel: 'wechat', conversationId: 'dm1', senderId: 'u1', messageId: 'w2', text: '支持分页', ts: sim.clock() });
  agg.push({ channel: 'feishu', conversationId: 'dm1', senderId: 'u1', messageId: 'f1', text: '看一下登录页', ts: sim.clock() });

  assert.equal(batches.length, 0, 'nothing flushed before silence window');
  await sim.advance(2500);

  assert.equal(batches.length, 2, 'one batch per channel');
  const wxBatch = batches.find((b) => b.channel === 'wechat');
  assert.equal(wxBatch.mergedCount, 2);
  assert.deepEqual(wxBatch.messageIds, ['w1', 'w2']);
  assert.equal(wxBatch.primaryMessageId, 'w2');
  assert.equal(agg.stats().compressionRatio, 1.5);
});

test('createBurstAggregator flushes immediately on anchored task ref without waiting', async () => {
  const sim = makeManualClock();
  const batches = [];
  const agg = createBurstAggregator({
    silenceMs: 3000,
    clock: sim.clock,
    setTimer: sim.setTimer,
    clearTimer: sim.clearTimer,
    onFlush: (b) => batches.push(b),
  });

  await agg.push({ channel: 'feishu', conversationId: 'g1', senderId: 'u1', messageId: 'f9', text: '#7 只改手机端', ts: sim.clock() });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].flushReason, 'immediate:anchor');
});
